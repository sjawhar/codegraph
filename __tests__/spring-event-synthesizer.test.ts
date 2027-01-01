/**
 * Spring application-event bridge (Java).
 *
 * Spring decouples an event publisher from its listener(s) through the application
 * event bus, linked by the EVENT TYPE: `eventPublisher.publishEvent(new XEvent(...))`
 * has no static edge to the `@EventListener void on(XEvent e)` that handles it (usually
 * in a different file). This bridges each `publishEvent(new XEvent(...))` site to every
 * listener of XEvent. Covers all four listener forms — param-typed `@EventListener`,
 * annotation-typed `@EventListener(XEvent.class)`, `@TransactionalEventListener`, and the
 * older `implements ApplicationListener<XEvent>` / `onApplicationEvent` — fans out to
 * multiple listeners of the same event, and proves precision: a published event with no
 * listener, and a same-file non-annotated method, both produce no edge.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';
import {
  SPRING_FANOUT_CAP, springEventDomain, springEventSites, springEventTypeEdges,
} from '../src/resolution/callback-synthesizer';
import { expectChannelsFromSiteFiles, indexedView, passRun } from './synthesis-channel-split';

describe('spring-event synthesizer', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spring-event-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  const writeProject = (files: Record<string, string>): void => {
    for (const [rel, body] of Object.entries(files)) write(rel, body);
  };

  /** The spring-event edges in the index, as `source>target via` rows. */
  const springRows = (cg: CodeGraph): Array<{ source: string; target: string; via: string }> =>
    (cg as any).db.db
      .prepare(
        `SELECT s.name source, t.name target, json_extract(e.metadata,'$.via') via
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'spring-event'`
      )
      .all();

  /** The first test's project: two published events with listeners of all four forms, one unheard event, one non-listener. */
  const SHOP_PROJECT: Record<string, string> = {
    'shop/OrderEvents.java': `package shop;
class OrderShippedEvent { }
class OrderCancelledEvent { }
class UnheardEvent { }
`,
    // Publisher — two events, one of them (UnheardEvent) has no listener.
    'shop/OrderService.java': `package shop;
import org.springframework.context.ApplicationEventPublisher;
class OrderService {
    private ApplicationEventPublisher publisher;
    void ship() {
        publisher.publishEvent(new OrderShippedEvent());
        publisher.publishEvent(new UnheardEvent());
    }
    void cancel() {
        publisher.publishEvent(new OrderCancelledEvent());
    }
}
`,
    // Form 1: param-typed @EventListener — plus a same-file NON-listener (no annotation).
    'shop/ShippingListener.java': `package shop;
import org.springframework.context.event.EventListener;
class ShippingListener {
    @EventListener
    public void onShipped(OrderShippedEvent event) { }

    public void helper(OrderShippedEvent event) { }
}
`,
    // Form 2: annotation-typed @EventListener(X.class) — fan-out, a 2nd OrderShipped listener.
    'shop/AuditListener.java': `package shop;
import org.springframework.context.event.EventListener;
class AuditListener {
    @EventListener(OrderShippedEvent.class)
    public void audit(OrderShippedEvent event) { }
}
`,
    // Form 3: @TransactionalEventListener — a 3rd OrderShipped listener.
    'shop/TxListener.java': `package shop;
import org.springframework.transaction.event.TransactionalEventListener;
class TxListener {
    @TransactionalEventListener
    public void afterShipped(OrderShippedEvent event) { }
}
`,
    // Form 4: older implements ApplicationListener<X> / onApplicationEvent.
    'shop/LegacyListener.java': `package shop;
import org.springframework.context.ApplicationListener;
class LegacyListener implements ApplicationListener<OrderCancelledEvent> {
    @Override
    public void onApplicationEvent(OrderCancelledEvent event) { }
}
`,

  };

  it('bridges publishEvent(new X) to every listener form of X, ignoring unheard events and non-listeners', async () => {
    writeProject(SHOP_PROJECT);

    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;

    const edges = db
      .prepare(
        `SELECT s.name source, t.name target, json_extract(e.metadata,'$.via') via
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'spring-event'`
      )
      .all();

    const targets = (src: string) =>
      edges.filter((r: any) => r.source === src).map((r: any) => r.target).sort();
    // ship() → all three OrderShippedEvent listeners (param-typed, annotation-typed, transactional).
    expect(targets('ship')).toEqual(['afterShipped', 'audit', 'onShipped']);
    // cancel() → the ApplicationListener<X> form.
    expect(targets('cancel')).toEqual(['onApplicationEvent']);
    // Every shipped edge is keyed by the event type.
    expect(edges.filter((r: any) => r.source === 'ship').every((r: any) => r.via === 'OrderShippedEvent')).toBe(true);
    // PRECISION: UnheardEvent has no listener → no edge; the non-annotated helper is never a target.
    expect(edges.some((r: any) => r.via === 'UnheardEvent')).toBe(false);
    expect(edges.some((r: any) => r.target === 'helper')).toBe(false);

    cg.close?.();
  });

  // INFRA-6812 R9 (D6, PR c4): an event type's re-run is given only the files
  // that hold its sites (its listeners and its publish sites).
  it('gives each event type its edges from only the files that hold its sites', async () => {
    writeProject(SHOP_PROJECT);
    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const { ctx } = indexedView(cg);
      expectChannelsFromSiteFiles({
        ctx,
        domain: springEventDomain(ctx),
        scan: (file, view) => springEventSites(file, view),
        channel: (type, files, view) => springEventTypeEdges(type, files, view),
        run: await passRun('springEdges', cg),
        minChannels: 2,
      });
    } finally {
      cg.close?.();
    }
  });

  // The fan-out cap counts per (publishing file, event type): one file that
  // publishes two types, each under the cap, emits every edge of both even when
  // their total passes the cap.
  it('caps fan-out per publishing file and event type, not per file', async () => {
    const perType = Math.floor(SPRING_FANOUT_CAP / 2);
    const listenersOf = (type: string): string[] => Array.from({ length: perType }, (_, i) => `on${type}${i}`);
    const listenerClass = (type: string): string => [
      'package bus;',
      'import org.springframework.context.event.EventListener;',
      `class ${type}Listeners {`,
      ...listenersOf(type).flatMap((name) => ['    @EventListener', `    public void ${name}(${type}Event event) { }`, '']),
      '}',
      '',
    ].join('\n');
    const published: Array<[string, string]> = [['m1', 'A'], ['m2', 'B'], ['m3', 'A'], ['m4', 'B']];
    writeProject({
      'bus/Events.java': 'package bus;\nclass AEvent { }\nclass BEvent { }\n',
      'bus/AListeners.java': listenerClass('A'),
      'bus/BListeners.java': listenerClass('B'),
      'bus/Publisher.java': [
        'package bus;',
        'import org.springframework.context.ApplicationEventPublisher;',
        'class Publisher {',
        '    private ApplicationEventPublisher publisher;',
        ...published.map(([method, type]) => `    void ${method}() { publisher.publishEvent(new ${type}Event()); }`),
        '}',
        '',
      ].join('\n'),
    });
    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const expected = published.flatMap(([method, type]) => listenersOf(type).map((name) => `${method}>${name}`));
      expect(expected.length).toBeGreaterThan(SPRING_FANOUT_CAP);
      const emitted = springRows(cg).map((r) => `${r.source}>${r.target}`);
      expect(emitted.sort()).toEqual(expected.sort());
    } finally {
      cg.close?.();
    }
  });

  it('produces no edges in a Spring app with no event bus (clean control)', async () => {
    write('shop/PlainService.java', `package shop;
import org.springframework.stereotype.Service;
@Service
class PlainService {
    private final Repo repo;
    PlainService(Repo repo) { this.repo = repo; }
    String find(String id) { return repo.get(id); }
}
`);
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;
    const count = db
      .prepare(`SELECT count(*) c FROM edges WHERE json_extract(metadata,'$.synthesizedBy') = 'spring-event'`)
      .get();
    expect(count.c).toBe(0);
    cg.close?.();
  });
});
