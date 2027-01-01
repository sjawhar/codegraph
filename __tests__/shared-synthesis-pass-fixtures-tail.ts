/**
 * c4's fixtures for the synthesis pass table (INFRA-6812 R9, D6, PR c4): one
 * `PassFixture` per `SYNTH_PASSES` entry on the c4 side of `synthPassSplit`.
 * `__tests__/shared-synthesis-pass-table.test.ts` (c3) takes these beside
 * c3's own fixtures, and `__tests__/shared-synthesis-pass-fixtures-tail.test.ts`
 * (c4) checks that the keys are the c4 side of the split at run time, that
 * each fixture emits its named edge in a fresh index, and that each meeting
 * edit changes that pass's edges in a fresh index.
 *
 * Each fixture is the smallest project the pass emits on, taken from the
 * pass's own tests where they exist. `meetingEdit` changes one natural
 * partition of the pass (the pass inventory in c3's design, section 2): it
 * renames, adds or removes the one thing the named edge joins.
 */
import type { PassFixture } from './shared-synthesis-pass-fixtures';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

const TAURI_CORE = lines(
  '#[tauri::command]',
  'fn greet() {}',
  'fn run() { tauri::Builder::default().invoke_handler(tauri::generate_handler![greet]).run(); }',
);
const tauriClient = (fn: string): string => lines(
  'import { invoke } from "@tauri-apps/api/core";',
  `export async function ${fn}() { return invoke<string>("greet"); }`,
);

const LARAVEL_APP = {
  artisan: '#!/usr/bin/env php\n<?php\n',
  'composer.json': '{"require":{"laravel/framework":"^11.0"}}\n',
  'routes/api.php': "<?php\nRoute::post('me', [AuthController::class, 'login']);\n",
  'app/Http/Controllers/AuthController.php': '<?php\nclass AuthController { public function login() {} }\n',
};
const authTest = (method: string): string => lines(
  '<?php',
  'class AuthTest extends TestCase {',
  `    public function ${method}() { $this->postJson('api/me', ['email' => 'a@b.c']); }`,
  '}',
);

const counterVue = (handler: string): string => lines(
  '<template>',
  `  <button @click="${handler}">+</button>`,
  '</template>',
  '',
  '<script setup>',
  `function ${handler}() {}`,
  '</script>',
);

const SVELTE_KIT_PACKAGE = '{"name":"app","devDependencies":{"@sveltejs/kit":"2","svelte":"5"}}\n';

const flutterCounter = (extra: string[]): string => lines(
  "import 'package:flutter/material.dart';",
  '',
  'class Counter extends StatefulWidget {',
  '  @override',
  '  State<Counter> createState() => CounterState();',
  '}',
  '',
  'class CounterState extends State<Counter> {',
  '  int count = 0;',
  '',
  '  void increment() {',
  '    setState(() {',
  '      count++;',
  '    });',
  '  }',
  ...extra,
  '',
  '  @override',
  '  Widget build(BuildContext context) {',
  "    return Text('$count');",
  '  }',
  '}',
);

const arkuiPage = (extra: string[]): string => lines(
  '@Entry',
  '@Component',
  'struct Page {',
  '  @State count: number = 0;',
  '',
  '  reset(): void {',
  '    this.count = 0;',
  '  }',
  ...extra,
  '',
  '  build() {',
  '    Column() {',
  '      Text(`${this.count}`)',
  '    }',
  '  }',
  '}',
);

const arkuiBus = (publisher: string): string => lines(
  "import emitter from '@ohos.events.emitter';",
  '',
  'export class EmitterConst {',
  '  static readonly ADD_EVENT_ID: number = 2;',
  '}',
  '',
  'class EventsId {',
  '  eventId: number;',
  '  constructor(eventId: number) {',
  '    this.eventId = eventId;',
  '  }',
  '}',
  '',
  'export class Bus {',
  '  subscribeCart(callback: Function): void {',
  '    let addGoodDataId: EventsId = new EventsId(EmitterConst.ADD_EVENT_ID);',
  '    emitter.on(addGoodDataId, (eventData) => {',
  '      callback(eventData);',
  '    });',
  '  }',
  '',
  `  ${publisher}(goodId: number): void {`,
  '    let addToCartId: EventsId = new EventsId(EmitterConst.ADD_EVENT_ID);',
  '    emitter.emit(addToCartId);',
  '  }',
  '}',
);

const arkuiHome = (method: string): string => lines(
  "import router from '@ohos.router';",
  '',
  '@Entry',
  '@Component',
  'struct Home {',
  `  ${method}(id: string): void {`,
  "    router.pushUrl({ url: 'pages/Detail', params: { id: id } });",
  '  }',
  '',
  '  build() {',
  '    Column() {',
  `      Button('go').onClick(this.${method})`,
  '    }',
  '  }',
  '}',
);

const cppShapes = (extra: string[]): string => lines(
  'class Shape {',
  ' public:',
  '  virtual double area() const { return 0; }',
  '};',
  '',
  'class Circle : public Shape {',
  ' public:',
  '  double area() const override { return 3.14; }',
  '};',
  ...extra,
);

const kotlinActual = (modifier: string): string => lines(
  'package com.example.shared',
  '',
  `${modifier}fun platformName(): String = "JVM"`,
);

const EXPO_PACKAGE = '{"name":"battery","dependencies":{"expo-modules-core":"1"}}\n';
const expoKotlin = (method: string): string => lines(
  'package expo.battery',
  '',
  'import expo.modules.kotlin.modules.Module',
  'import expo.modules.kotlin.modules.ModuleDefinition',
  '',
  'class BatteryModule : Module() {',
  '  override fun definition() = ModuleDefinition {',
  '    Name("Battery")',
  `    AsyncFunction("${method}") { 1 }`,
  '  }',
  '}',
);

const mybatisXml = (id: string): string => lines(
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<mapper namespace="com.shop.UserMapper">',
  `  <select id="${id}" resultType="User">SELECT * FROM users WHERE id = #{id}</select>`,
  '</mapper>',
);

const springListener = (method: string): string => lines(
  'package shop;',
  'import org.springframework.context.event.EventListener;',
  'class ShippingListener {',
  '    @EventListener',
  `    public void ${method}(OrderShippedEvent event) { }`,
  '}',
);

const mediatrController = (method: string): string => lines(
  'namespace Shop;',
  'using MediatR;',
  'using System.Threading.Tasks;',
  'public class ThingsController {',
  '    private readonly ISender _mediator;',
  '    public ThingsController(ISender mediator) { _mediator = mediator; }',
  `    public async Task ${method}() {`,
  '        var vm = await _mediator.Send(new GetThingsQuery());',
  '    }',
  '}',
);

const sidekiqService = (method: string): string => lines(
  'class UserService',
  `  def ${method}(user)`,
  '    DestroyUserWorker.perform_async(user.id)',
  '  end',
  'end',
);

const erlangWorker = (behaviour: string[]): string => lines(
  '-module(worker_a).',
  ...behaviour,
  '-export([handle_thing/1]).',
  '',
  'handle_thing(X) -> {ok, X}.',
);

const laravelService = (method: string): string => lines(
  '<?php',
  'namespace App\\Services;',
  'use App\\Events\\SongLiked;',
  'class SongService {',
  `    public function ${method}(int $id): void { event(new SongLiked($id)); }`,
  '}',
);

const TXN = lines(
  'class PlainTxn {',
  ' public:',
  '  void Put(int k) {}',
  '};',
  'class FancyTxn {',
  ' public:',
  '  void Put(int k) {}',
  '};',
);
const MIXIN = lines(
  '#include "txn.h"',
  'template <typename Txn>',
  'class Mixin : public Txn {',
  ' public:',
  '  void Add(int k) { Txn::Put(k); }',
  '};',
);
const templateUse = (argument: string): string => lines(
  '#include "mixin.h"',
  `void Run() { auto* m = new Mixin<${argument}>(); m->Add(1); }`,
);

const nixWriter = (agent: string): string => lines(
  '{ config, lib, ... }:',
  '{',
  '  config = lib.mkIf config.services.yabai.enable {',
  `    launchd.user.agents.${agent} = {`,
  '      command = "yabai";',
  '      keepAlive = true;',
  '    };',
  '  };',
  '}',
);

export const TAIL_PASS_FIXTURES: Record<string, PassFixture> = {
  tauriEdges: {
    files: { 'src-tauri/src/lib.rs': TAURI_CORE, 'src/a.ts': tauriClient('click') },
    edge: { source: 'click', target: 'greet', kind: 'calls', synthesizedBy: 'tauri-command' },
    meetingEdit: { 'src/a.ts': tauriClient('press') },
  },
  testRequestEdges: {
    files: { ...LARAVEL_APP, 'tests/Feature/AuthTest.php': authTest('testLogin') },
    edge: { source: 'testLogin', target: 'POST /api/me', synthesizedBy: 'test-request' },
    meetingEdit: { 'tests/Feature/AuthTest.php': authTest('testSignIn') },
  },
  vueEdges: {
    files: { 'src/components/Counter.vue': counterVue('increment') },
    edge: { source: 'Counter', target: 'increment', kind: 'calls', synthesizedBy: 'vue-handler' },
    meetingEdit: { 'src/components/Counter.vue': counterVue('decrement') },
  },
  svelteKitEdges: {
    files: {
      'package.json': SVELTE_KIT_PACKAGE,
      'src/routes/blog/+page.svelte': '<script>\n  export let data\n</script>\n<h1>{data.title}</h1>\n',
      'src/routes/blog/+page.server.js': 'export function load() {\n  return { title: "Blog" };\n}\n',
    },
    edge: { source: '+page', target: 'load', kind: 'calls', synthesizedBy: 'sveltekit-load' },
    meetingEdit: {
      'src/routes/blog/+page.server.js': 'export function load() {\n  return { title: "Blog" };\n}\nexport function count() {\n  return 1;\n}\n',
    },
  },
  flutterEdges: {
    files: { 'lib/counter.dart': flutterCounter([]) },
    edge: { source: 'increment', target: 'build', kind: 'calls', synthesizedBy: 'flutter-build' },
    meetingEdit: {
      'lib/counter.dart': flutterCounter(['', '  void reset() {', '    setState(() {', '      count = 0;', '    });', '  }']),
    },
  },
  arkuiStateEdges: {
    files: { 'entry/src/main/ets/pages/Page.ets': arkuiPage([]) },
    edge: { source: 'Page::reset', target: 'Page::build', kind: 'calls', synthesizedBy: 'arkui-state' },
    meetingEdit: {
      'entry/src/main/ets/pages/Page.ets': arkuiPage(['', '  bump(): void {', '    this.count = this.count + 1;', '  }']),
    },
  },
  arkuiEmitter: {
    files: { 'entry/src/main/ets/common/Bus.ets': arkuiBus('publishAdd') },
    edge: { source: 'Bus::publishAdd', target: 'Bus::subscribeCart', kind: 'calls', synthesizedBy: 'arkui-emitter' },
    meetingEdit: { 'entry/src/main/ets/common/Bus.ets': arkuiBus('publishAddGood') },
  },
  arkuiRoutes: {
    files: {
      'entry/src/main/ets/pages/Detail.ets': lines('@Entry', '@Component', 'struct Detail {', '  build() {', '    Column() {', '      Text("detail")', '    }', '  }', '}'),
      'entry/src/main/ets/pages/Home.ets': arkuiHome('openDetail'),
    },
    edge: { source: 'Home::openDetail', target: 'Detail', kind: 'calls', synthesizedBy: 'arkui-route' },
    meetingEdit: { 'entry/src/main/ets/pages/Home.ets': arkuiHome('showDetail') },
  },
  cppEdges: {
    files: { 'src/shape.cpp': cppShapes([]) },
    edge: { source: 'Shape::area', target: 'Circle::area', kind: 'calls', synthesizedBy: 'cpp-override' },
    meetingEdit: {
      'src/shape.cpp': cppShapes(['', 'class Square : public Shape {', ' public:', '  double area() const override { return 1.0; }', '};']),
    },
  },
  kotlinExpectActual: {
    files: {
      'shared/src/commonMain/kotlin/Platform.kt': lines('package com.example.shared', '', 'expect fun platformName(): String'),
      'shared/src/jvmMain/kotlin/Platform.jvm.kt': kotlinActual('actual '),
    },
    edge: { source: 'platformName', target: 'platformName', synthesizedBy: 'kotlin-expect-actual' },
    meetingEdit: { 'shared/src/jvmMain/kotlin/Platform.jvm.kt': kotlinActual('') },
  },
  expoXPlatEdges: {
    files: {
      'package.json': EXPO_PACKAGE,
      'ios/BatteryModule.swift': lines(
        'import ExpoModulesCore',
        '',
        'public class BatteryModule: Module {',
        '  public func definition() -> ModuleDefinition {',
        '    Name("Battery")',
        '    AsyncFunction("getLevel") { () -> Int in',
        '      return 1',
        '    }',
        '  }',
        '}',
      ),
      'android/src/main/java/expo/battery/BatteryModule.kt': expoKotlin('getLevel'),
    },
    edge: { source: 'getLevel', target: 'getLevel', kind: 'calls', synthesizedBy: 'expo-cross-platform' },
    meetingEdit: { 'android/src/main/java/expo/battery/BatteryModule.kt': expoKotlin('getLevelAsync') },
  },
  mybatisEdges: {
    files: {
      'src/main/java/com/shop/UserMapper.java': lines('package com.shop;', '', 'public interface UserMapper {', '    User findById(long id);', '}'),
      'src/main/resources/com/shop/UserMapper.xml': mybatisXml('findById'),
    },
    edge: { source: 'findById', target: 'findById', kind: 'calls', synthesizedBy: 'mybatis-java-xml' },
    meetingEdit: { 'src/main/resources/com/shop/UserMapper.xml': mybatisXml('findByEmail') },
  },
  springEdges: {
    files: {
      'shop/OrderEvents.java': lines('package shop;', 'class OrderShippedEvent { }'),
      'shop/OrderService.java': lines(
        'package shop;',
        'import org.springframework.context.ApplicationEventPublisher;',
        'class OrderService {',
        '    private ApplicationEventPublisher publisher;',
        '    void ship() {',
        '        publisher.publishEvent(new OrderShippedEvent());',
        '    }',
        '}',
      ),
      'shop/ShippingListener.java': springListener('onShipped'),
    },
    edge: { source: 'ship', target: 'onShipped', synthesizedBy: 'spring-event' },
    meetingEdit: { 'shop/ShippingListener.java': springListener('handleShipped') },
  },
  mediatrEdges: {
    files: {
      'Requests.cs': lines('namespace Shop;', 'using MediatR;', 'public record GetThingsQuery : IRequest<ThingsVm>;'),
      'Handlers.cs': lines(
        'namespace Shop;',
        'using MediatR;',
        'using System.Threading;',
        'using System.Threading.Tasks;',
        'public class GetThingsQueryHandler : IRequestHandler<GetThingsQuery, ThingsVm> {',
        '    public Task<ThingsVm> Handle(GetThingsQuery request, CancellationToken ct) => Task.FromResult(new ThingsVm());',
        '}',
      ),
      'ThingsController.cs': mediatrController('GetThings'),
    },
    edge: { source: 'GetThings', target: 'Handle', synthesizedBy: 'mediatr-dispatch' },
    meetingEdit: { 'ThingsController.cs': mediatrController('ListThings') },
  },
  sidekiqEdges: {
    files: {
      'app/workers/destroy_user_worker.rb': lines(
        'class DestroyUserWorker',
        '  include Sidekiq::Worker',
        '  def perform(user_id)',
        '    User.find(user_id).destroy!',
        '  end',
        'end',
      ),
      'app/services/user_service.rb': sidekiqService('deactivate'),
    },
    edge: { source: 'deactivate', target: 'perform', synthesizedBy: 'sidekiq-dispatch' },
    meetingEdit: { 'app/services/user_service.rb': sidekiqService('suspend') },
  },
  erlangBehaviourEdges: {
    files: {
      'src/worker_behaviour.erl': lines(
        '-module(worker_behaviour).',
        '',
        '-callback handle_thing(Arg :: term()) -> ok | {error, term()}.',
        '',
        '-export([dispatch/2]).',
        '',
        'dispatch(Mod, Arg) ->',
        '    Mod:handle_thing(Arg).',
      ),
      'src/worker_a.erl': erlangWorker(['-behaviour(worker_behaviour).']),
    },
    edge: { source: 'dispatch', target: 'handle_thing', synthesizedBy: 'erlang-behaviour' },
    meetingEdit: { 'src/worker_a.erl': erlangWorker([]) },
  },
  laravelEdges: {
    files: {
      'app/Events/SongLiked.php': lines(
        '<?php',
        'namespace App\\Events;',
        'class SongLiked {',
        '  public int $id; public function __construct(int $id) { $this->id = $id; }',
        '}',
      ),
      'app/Listeners/LoveTrack.php': lines(
        '<?php',
        'namespace App\\Listeners;',
        'use App\\Events\\SongLiked;',
        'class LoveTrack {',
        '    public function handle(SongLiked $event): void {}',
        '}',
      ),
      'app/Services/SongService.php': laravelService('like'),
    },
    edge: { source: 'like', target: 'handle', synthesizedBy: 'laravel-event' },
    meetingEdit: { 'app/Services/SongService.php': laravelService('favorite') },
  },
  cppTemplateEdges: {
    files: { 'txn.h': TXN, 'mixin.h': MIXIN, 'use.cc': templateUse('PlainTxn') },
    edge: { source: 'Mixin::Add', target: 'PlainTxn::Put', kind: 'calls', synthesizedBy: 'cpp-template-argument' },
    meetingEdit: { 'use.cc': templateUse('FancyTxn') },
  },
  svelteKitPageEdges: {
    files: {
      'package.json': SVELTE_KIT_PACKAGE,
      'src/routes/login/+page.svelte': '<h1>Login</h1>\n',
      'src/routes/register/+page.svelte': '<h1>Register</h1>\n',
    },
    edge: { source: '/register', target: '+page', kind: 'calls', synthesizedBy: 'sveltekit-page' },
    meetingEdit: { 'src/routes/about/+page.svelte': '<h1>About</h1>\n' },
  },
  svelteKitLinkEdges: {
    files: {
      'package.json': SVELTE_KIT_PACKAGE,
      'src/routes/login/+page.svelte': '<script>\n  export let form\n</script>\n<a href="/register">Need an account?</a>\n',
      'src/routes/register/+page.svelte': '<h1>Register</h1>\n',
    },
    edge: { source: '+page', target: '/register', kind: 'navigates', synthesizedBy: 'sveltekit-link' },
    meetingEdit: { 'src/routes/login/+page.svelte': '<script>\n  export let form\n</script>\n<h1>Login</h1>\n' },
  },
  nixOptionEdges: {
    files: {
      'modules/launchd.nix': lines(
        '{ config, lib, ... }:',
        '{',
        '  options.launchd.user.agents = lib.mkOption {',
        '    type = lib.types.attrsOf (lib.types.submodule {});',
        '    default = {};',
        '    description = "launchd agents";',
        '  };',
        '}',
      ),
      'modules/yabai.nix': nixWriter('yabai'),
    },
    edge: { source: 'launchd.user.agents.yabai', target: 'options.launchd.user.agents', synthesizedBy: 'nix-option-path' },
    meetingEdit: { 'modules/yabai.nix': nixWriter('skhd') },
  },
};
