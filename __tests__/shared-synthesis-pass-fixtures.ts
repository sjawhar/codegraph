/**
 * Shared types and the c3/c4 split for the synthesis pass table (INFRA-6812 R9,
 * PRs c3 and c4, D6). c4 adds its fixtures in
 * `__tests__/shared-synthesis-pass-fixtures-tail.ts` (`TAIL_PASS_FIXTURES`).
 *
 * The split is computed from the registry at run time, never kept by hand: c3
 * owns every `SYNTH_PASSES` entry whose gate holds when only the languages of
 * the Legion repositories are present (ALWAYS-gated passes included), and c4
 * owns the rest.
 */
import { SYNTH_PASSES, type SynthPassDef } from '../src/resolution/callback-synthesizer';

export interface PassFixture {
  files: Record<string, string>;                       // project tree at base build
  edge: { source: string; target: string; kind?: string; synthesizedBy?: string }; // node names; synthesizedBy = edge.metadata.synthesizedBy
  meetingEdit: Record<string, string | null>;          // arm (ii): edit meeting the pass's reads; null deletes
  unrelatedEdit?: Record<string, string | null>;       // arm (i) override; default edits only zz_unrelated/other.py, which the table adds to every fixture
  meetingPartitions?: readonly string[];                // arm (ii): the partitions the meeting edit must re-run, when their names are stable; evaluated must equal this set
}

/** The languages of the Legion repositories (the split C3Lead and C4Lead agreed, 2026-12-31T20:38:07Z). */
export const LEGION_LANGUAGES: ReadonlySet<string> = new Set(['go', 'typescript', 'tsx', 'javascript', 'jsx', 'c', 'python']);

/**
 * The pass names each PR owns, in registry order: c3 when the pass's gate holds
 * with `has(...ls) = ls.some(l => LEGION_LANGUAGES.has(l))` (the same `has` shape
 * `synthesizeCallbackEdges` builds from the indexed languages), else c4.
 * `passes` is the registry; a test passes another list to check the rule itself.
 */
export function synthPassSplit(passes: readonly Pick<SynthPassDef, 'name' | 'gate'>[] = SYNTH_PASSES): { c3: string[]; c4: string[] } {
  const has = (...ls: string[]): boolean => ls.some(l => LEGION_LANGUAGES.has(l));
  const split = { c3: [] as string[], c4: [] as string[] };
  for (const pass of passes) (pass.gate(has) ? split.c3 : split.c4).push(pass.name);
  return split;
}

// ---------------------------------------------------------------------------
// c3's fixtures: one per pass on the split's c3 side (`synthPassSplit().c3`, at
// run time). Each is the smallest project on which the pass emits its named edge
// in a fresh index; `meetingEdit` meets one natural partition of the pass (repair
// plan section 3; design `c3lead.PAf0Bj/design.md` section 2, column "Natural
// partition") and changes the pass's output; `unrelatedEdit` is left to the
// table's default (only `zz_unrelated/other.py`) unless a pass reads that file.
// Most are cut down from the pass's own tests (named beside each fixture).

const REACT_PACKAGE = JSON.stringify({ name: 'app', dependencies: { react: '18.2.0' } });
const RN_PACKAGE = JSON.stringify({ name: 'app', dependencies: { 'react-native': '0.74.0', react: '18.2.0' } });

export const C3_PASS_FIXTURES: Record<string, PassFixture> = {
  // field-channel-synthesizer (shared-field-channel-synthesis.test.ts): a Set field a method fills and another iterates.
  fieldEdges: {
    files: {
      'store.ts': 'export class Store {\n  handlers = new Set<Function>();\n  subscribe(cb: Function) { this.handlers.add(cb); }\n  emit() { this.handlers.forEach(h => h()); }\n}\n',
      'wire.ts': "import { Store } from './store';\nexport class Wire {\n  store = new Store();\n  wire() { this.store.subscribe(this.handle); }\n  handle() {}\n}\n",
      'bus.ts': 'export class Bus {\n  listeners = new Set<Function>();\n  listen(cb: Function) { this.listeners.add(cb); }\n  fire() { this.listeners.forEach(l => l()); }\n}\n',
      'radio.ts': "import { Bus } from './bus';\nexport class Radio {\n  bus = new Bus();\n  tune() { this.bus.listen(this.onSignal); }\n  onSignal() {}\n}\n",
    },
    edge: { source: 'emit', target: 'handle', synthesizedBy: 'callback' },
    meetingEdit: { 'wire.ts': "import { Store } from './store';\nexport class Wire {\n  store = new Store();\n  wire() { this.store.subscribe(this.handleLater); }\n  handle() {}\n  handleLater() {}\n}\n" },
    meetingPartitions: ['store.ts'],
  },
  // closure-collection-synthesizer.test.ts: a Swift closure collection iterated and invoked, appended in another class.
  closureCollEdges: {
    files: {
      'Request.swift': 'class Request {\n    var validators: [() -> Void] = []\n    var handlers: [() -> Void] = []\n\n    func didCompleteTask() {\n        validators.forEach { $0() }\n    }\n\n    func runHandlers() {\n        handlers.forEach { $0() }\n    }\n}\n',
      'DataRequest.swift': 'class DataRequest: Request {\n    func validate(_ validation: @escaping () -> Void) -> Self {\n        validators.append(validation)\n        return self\n    }\n}\n',
      'EventRequest.swift': 'class EventRequest: Request {\n    func onEvent(_ handler: @escaping () -> Void) {\n        handlers.append(handler)\n    }\n}\n',
    },
    edge: { source: 'didCompleteTask', target: 'validate', synthesizedBy: 'closure-collection' },
    meetingEdit: { 'DataRequest.swift': 'class DataRequest: Request {\n    func validateAll(_ validation: @escaping () -> Void) -> Self {\n        validators.append(validation)\n        return self\n    }\n}\n' },
  },
  // tier-http-wildcard-routes.test.ts: a client's literal fetch onto the Express route it reaches.
  tierEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'app', dependencies: { express: '4.19.0' } }),
      'src/server.js': "const express = require('express')\nconst app = express()\nfunction listUsers (req, res) { res.json([]) }\nfunction listItems (req, res) { res.json([]) }\napp.get('/api/users', listUsers)\napp.get('/api/items', listItems)\nmodule.exports = app\n",
      'src/client.js': "async function loadUsers () { return fetch('/api/users') }\nmodule.exports = { loadUsers }\n",
      'src/items.js': "async function loadItems () { return fetch('/api/items') }\nmodule.exports = { loadItems }\n",
    },
    edge: { source: 'loadUsers', target: 'GET /api/users', synthesizedBy: 'http-client' },
    meetingEdit: { 'src/client.js': "async function loadUsers () { return fetch('/api/items') }\nmodule.exports = { loadUsers }\n" },
  },
  // event-emitter-synthesizer (shared-synthesis-h1-extends.test.ts): an emit on this paired with an on in a subclass.
  emitterEdges: {
    files: {
      'a.ts': "import { EventEmitter } from 'events';\nexport class Base extends EventEmitter {\n  fire() { this.emit('ping'); }\n}\n",
      'c.ts': "import { Base } from './a';\nexport class Leaf extends Base {\n  constructor() { super(); this.on('ping', this.onPing); }\n  onPing() { return 1; }\n}\n",
      'd.ts': "import { EventEmitter } from 'events';\nexport class Other extends EventEmitter {\n  constructor() { super(); this.on('pong', this.onPong); }\n  ring() { this.emit('pong'); }\n  onPong() { return 2; }\n}\n",
    },
    edge: { source: 'fire', target: 'onPing', synthesizedBy: 'event-emitter' },
    meetingEdit: { 'c.ts': "import { Base } from './a';\nexport class Leaf extends Base {\n  constructor() { super(); this.on('ping', this.handlePing); }\n  handlePing() { return 1; }\n}\n" },
    meetingPartitions: ['ping'],
  },
  // react-render-synthesizer: a method that calls this.setState re-runs its class's render.
  renderEdges: {
    files: {
      'package.json': REACT_PACKAGE,
      'src/Counter.tsx': "import React from 'react';\nexport class Counter extends React.Component {\n  increment() { this.setState({ n: 1 }); }\n  render() { return <div />; }\n}\n",
      'src/Toggle.tsx': "import React from 'react';\nexport class Toggle extends React.Component {\n  flip() { this.setState({ on: true }); }\n  render() { return <span />; }\n}\n",
    },
    edge: { source: 'increment', target: 'render', synthesizedBy: 'react-render' },
    meetingEdit: { 'src/Counter.tsx': "import React from 'react';\nexport class Counter extends React.Component {\n  increment() { this.setState({ n: 1 }); }\n  reset() { this.setState({ n: 0 }); }\n  render() { return <div />; }\n}\n" },
  },
  // jsx-render-outside-function.test.ts: a component renders a capitalised child.
  jsxEdges: {
    files: {
      'package.json': REACT_PACKAGE,
      'src/Card.tsx': 'export function Card() { return <div>card</div>; }\n',
      'src/Badge.tsx': 'export function Badge() { return <span>badge</span>; }\n',
      'src/App.tsx': "import { Card } from './Card';\nexport function App() { return <Card />; }\n",
      'src/Side.tsx': "import { Badge } from './Badge';\nexport function Side() { return <Badge />; }\n",
    },
    edge: { source: 'App', target: 'Card', synthesizedBy: 'jsx-render' },
    meetingEdit: { 'src/App.tsx': "import { Badge } from './Badge';\nexport function App() { return <Badge />; }\n" },
    meetingPartitions: ['src/App.tsx'],
  },
  // pascalFormEdges: a Delphi unit and the form definition beside it.
  pascalEdges: {
    files: {
      'UFRMAbout.pas': "unit UFRMAbout;\n\ninterface\n\nuses Forms;\n\ntype\n  TFRMAbout = class(TForm)\n  end;\n\nimplementation\n\n{$R *.dfm}\n\nend.\n",
      'UFRMAbout.dfm': "object FRMAbout: TFRMAbout\n  Caption = 'About'\nend\n",
      'UFRMMain.pas': "unit UFRMMain;\n\ninterface\n\nuses Forms;\n\ntype\n  TFRMMain = class(TForm)\n  end;\n\nimplementation\n\n{$R *.dfm}\n\nend.\n",
      'UFRMMain.dfm': "object FRMMain: TFRMMain\n  Caption = 'Main'\nend\n",
    },
    edge: { source: 'UFRMAbout.pas', target: 'UFRMAbout.dfm', synthesizedBy: 'pascal-form' },
    meetingEdit: { 'UFRMAbout.dfm': null },
  },
  // interface-override-synthesis (synthesized-hop.test.ts): an interface method onto its implementation.
  ifaceEdges: {
    files: {
      'src/exporter.ts': 'export interface Exporter {\n  exportReport(data: string): string;\n}\n',
      'src/pdf-exporter.ts': "import type { Exporter } from './exporter';\nexport class PdfExporter implements Exporter {\n  exportReport(data: string): string {\n    return data;\n  }\n}\n",
      'src/loader.ts': 'export interface Loader {\n  load(path: string): string;\n}\n',
      'src/file-loader.ts': "import type { Loader } from './loader';\nexport class FileLoader implements Loader {\n  load(path: string): string {\n    return path;\n  }\n}\n",
    },
    edge: { source: 'exportReport', target: 'exportReport', synthesizedBy: 'interface-impl' },
    meetingEdit: { 'src/pdf-exporter.ts': "import type { Exporter } from './exporter';\nexport class PdfExporter implements Exporter {\n  // moved down a line\n  exportReport(data: string): string {\n    return data;\n  }\n}\n" },
  },
  // frameworks-integration.test.ts: an UnimplementedXxxServer stub method onto the hand-written impl.
  goGrpcEdges: {
    files: {
      'go.mod': 'module example.com/bank\n\ngo 1.22\n',
      'tx_grpc.pb.go': 'package bank\n\ntype UnimplementedMsgServer struct{}\n\nfunc (UnimplementedMsgServer) Send(ctx context.Context, req *MsgSend) (*MsgSendResponse, error) { return nil, nil }\nfunc (UnimplementedMsgServer) mustEmbedUnimplementedMsgServer() {}\n',
      'msg_server.go': 'package bank\n\ntype msgServer struct{}\n\nfunc (m msgServer) Send(ctx context.Context, req *MsgSend) (*MsgSendResponse, error) {\n  return nil, nil\n}\n',
    },
    edge: { source: 'Send', target: 'Send', kind: 'calls', synthesizedBy: 'go-grpc-stub-impl' },
    meetingEdit: { 'msg_server.go': 'package bank\n\ntype msgServer struct{}\n\nfunc (m msgServer) Transfer(ctx context.Context, req *MsgSend) (*MsgSendResponse, error) {\n  return nil, nil\n}\n' },
  },
  // rn-event-channel.test.ts: an ObjC sendEventWithName onto the JS addListener handler.
  rnEventEdgesList: {
    files: {
      'package.json': RN_PACKAGE,
      'Emitter.m': '@implementation Emitter\n- (void)reportLocation {\n    [self sendEventWithName:@"locationUpdate" body:@{}];\n}\n- (void)reportBattery {\n    [self sendEventWithName:@"batteryUpdate" body:@{}];\n}\n@end\n',
      'App.js': "function onLocation(payload) {\n    console.log(payload);\n}\nemitter.addListener('locationUpdate', onLocation);\n",
      'Battery.js': "function onBattery(payload) {\n    console.log(payload);\n}\nemitter.addListener('batteryUpdate', onBattery);\n",
    },
    edge: { source: 'reportLocation', target: 'onLocation', synthesizedBy: 'rn-event-channel' },
    meetingEdit: { 'App.js': "function handleLocation(payload) {\n    console.log(payload);\n}\nemitter.addListener('locationUpdate', handleLocation);\n" },
  },
  // fabric-view.test.ts: a Fabric codegen component onto its native iOS view class.
  fabricNativeEdges: {
    files: {
      'package.json': RN_PACKAGE,
      'spec/MyViewNativeComponent.ts': "import { codegenNativeComponent } from 'react-native';\nimport type { ViewProps } from 'react-native';\nexport interface NativeProps extends ViewProps { color?: string; }\nexport default codegenNativeComponent<NativeProps>('MyView');\n",
      'ios/MyView.mm': '@interface MyViewView : UIView\n@end\n@implementation MyViewView\n- (void)setColor:(NSString *)c { }\n@end\n',
    },
    edge: { source: 'MyView', target: 'MyViewView', synthesizedBy: 'fabric-native-impl' },
    meetingEdit: { 'ios/MyView.mm': '@interface MyViewImpl : UIView\n@end\n@implementation MyViewImpl\n- (void)setColor:(NSString *)c { }\n@end\n' },
  },
  // react-native-bridge.test.ts: the Android and iOS impls of a JS-called native method.
  rnXPlatEdges: {
    files: {
      'package.json': RN_PACKAGE,
      'index.ts': "import { NativeModules } from 'react-native';\nexport function ping() { return NativeModules.RNThing.uniquePingMethod(); }\n",
      'RNThing.java': 'public class RNThing extends ReactContextBaseJavaModule {\n  @Override public String getName() { return "RNThing"; }\n  @ReactMethod public void uniquePingMethod(Callback cb) {}\n}\n',
      'RNThing.m': '@implementation RNThing\nRCT_EXPORT_MODULE()\nRCT_EXPORT_METHOD(uniquePingMethod:(RCTResponseSenderBlock)cb) {}\n@end\n',
    },
    edge: { source: 'uniquePingMethod', target: 'uniquePingMethod', synthesizedBy: 'rn-cross-platform' },
    meetingEdit: { 'RNThing.m': '@implementation RNThing\nRCT_EXPORT_MODULE()\nRCT_EXPORT_METHOD(otherPingMethod:(RCTResponseSenderBlock)cb) {}\n@end\n' },
  },
  // gin-middleware-chain.test.ts: Context.Next onto the handlers registered with Use.
  ginEdges: {
    files: {
      'go.mod': 'module ginapp\n\ngo 1.21\n',
      'gin.go': 'package gin\n\ntype HandlerFunc func(*Context)\ntype HandlersChain []HandlerFunc\n\ntype Context struct {\n\thandlers HandlersChain\n\tindex    int8\n}\n\nfunc (c *Context) Next() {\n\tc.index++\n\tfor c.index < int8(len(c.handlers)) {\n\t\tc.handlers[c.index](c)\n\t\tc.index++\n\t}\n}\n\ntype Engine struct {\n\tHandlers HandlersChain\n}\n\nfunc (e *Engine) Use(middleware ...HandlerFunc) {\n\te.Handlers = append(e.Handlers, middleware...)\n}\n',
      'app.go': 'package gin\n\nfunc Logger(c *Context) {}\n\nfunc setup() {\n\te := &Engine{}\n\te.Use(Logger)\n}\n',
    },
    edge: { source: 'Next', target: 'Logger', synthesizedBy: 'gin-middleware-chain' },
    meetingEdit: { 'app.go': 'package gin\n\nfunc Logger(c *Context) {}\nfunc Recovery(c *Context) {}\n\nfunc setup() {\n\te := &Engine{}\n\te.Use(Logger, Recovery)\n}\n' },
  },
  // redux-thunk-synthesizer.test.ts: a thunk constant onto the thunk it dispatches.
  thunkEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@reduxjs/toolkit': '2.2.0' } }),
      'thunks.ts': "import { createAsyncThunk } from '@reduxjs/toolkit';\n\nexport const deepThunk = createAsyncThunk('app/deep', async (n: number) => {\n  return n * 2;\n});\n\nexport const innerThunk = createAsyncThunk('app/inner', async (n: number, { dispatch }) => {\n  return dispatch(deepThunk(n));\n});\n\nexport const outerThunk = createAsyncThunk('app/outer', async (n: number, { dispatch }) => {\n  await dispatch(innerThunk(n));\n});\n",
    },
    edge: { source: 'outerThunk', target: 'innerThunk', synthesizedBy: 'redux-thunk' },
    meetingEdit: { 'thunks.ts': "import { createAsyncThunk } from '@reduxjs/toolkit';\n\nexport const deepThunk = createAsyncThunk('app/deep', async (n: number) => {\n  return n * 2;\n});\n\nexport const innerThunk = createAsyncThunk('app/inner', async (n: number, { dispatch }) => {\n  return dispatch(deepThunk(n));\n});\n\nexport const outerThunk = createAsyncThunk('app/outer', async (n: number, { dispatch }) => {\n  await dispatch(deepThunk(n));\n});\n" },
  },
  // const-alias-flow.test.ts: a constant that hands on an object's method.
  constAliasEdges: {
    files: {
      'src/path.ts': "export const posix = {\n  extname(path: string): string {\n    return path;\n  },\n  basename(path: string): string {\n    return path;\n  },\n};\nexport const extname = posix.extname;\n",
      'src/fs.ts': "export const node = {\n  read(path: string): string {\n    return path;\n  },\n};\nexport const read = node.read;\n",
    },
    edge: { source: 'extname', target: 'extname', synthesizedBy: 'const-alias' },
    meetingEdit: { 'src/path.ts': "export const posix = {\n  extname(path: string): string {\n    return path;\n  },\n  basename(path: string): string {\n    return path;\n  },\n};\nexport const extname = posix.basename;\n" },
    meetingPartitions: ['src/path.ts'],
  },
  // object-registry-synthesizer.test.ts: a dispatcher onto each registered command's execute.
  registryEdges: {
    files: {
      'commands.ts': "export class AddCommand { execute() { return 'add'; } }\nexport class RemoveCommand { execute() { return 'remove'; } }\n",
      'manager.ts': "import { AddCommand, RemoveCommand } from './commands';\n\nconst Cmd = { ADD: 'add', REMOVE: 'remove' };\n\nclass CommandManager {\n  commands = {\n    [Cmd.ADD]: AddCommand,\n    [Cmd.REMOVE]: RemoveCommand,\n  };\n\n  executeCommand(command: string) {\n    return new this.commands[command]().execute();\n  }\n}\n",
    },
    edge: { source: 'executeCommand', target: 'execute', synthesizedBy: 'object-registry' },
    meetingEdit: { 'manager.ts': "import { AddCommand, RemoveCommand } from './commands';\n\nconst Cmd = { ADD: 'add', REMOVE: 'remove' };\n\nclass CommandManager {\n  commands = {\n    [Cmd.ADD]: AddCommand,\n  };\n\n  executeCommand(command: string) {\n    return new this.commands[command]().execute();\n  }\n}\n" },
    meetingPartitions: ['manager.ts'],
  },
  // rtk-query-synthesizer.test.ts: a generated hook onto its endpoint.
  rtkEdges: {
    files: {
      'fiatRampApi.ts': "import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';\nimport { fetchRamps } from './ramps';\n\nexport const fiatRampApi = createApi({\n  reducerPath: 'fiatRampApi',\n  baseQuery: fetchBaseQuery({ baseUrl: '/' }),\n  endpoints: build => ({\n    getFiatRamps: build.query({\n      queryFn: async () => {\n        const data = await fetchRamps();\n        return { data };\n      },\n    }),\n    placeOrder: build.mutation({\n      query: body => ({ url: 'order', method: 'POST', body }),\n    }),\n  }),\n});\n\nexport const { useGetFiatRampsQuery, usePlaceOrderMutation } = fiatRampApi;\n",
      'ramps.ts': 'export async function fetchRamps() { return []; }\n',
    },
    edge: { source: 'useGetFiatRampsQuery', target: 'getFiatRamps', synthesizedBy: 'rtk-query' },
    meetingEdit: { 'fiatRampApi.ts': "import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';\nimport { fetchRamps } from './ramps';\n\nexport const fiatRampApi = createApi({\n  reducerPath: 'fiatRampApi',\n  baseQuery: fetchBaseQuery({ baseUrl: '/' }),\n  endpoints: build => ({\n    getFiatRamps: build.query({\n      queryFn: async () => {\n        const data = await fetchRamps();\n        return { data };\n      },\n    }),\n    placeOrder: build.mutation({\n      query: body => ({ url: 'order', method: 'POST', body }),\n    }),\n  }),\n});\n\nexport const { useGetFiatRampsQuery, usePlaceOrderMutation, useLazyGetFiatRampsQuery } = fiatRampApi;\n" },
  },
  // pinia-store-synthesizer.test.ts: a store action called on the store a consumer binds.
  piniaEdges: {
    files: {
      'authStore.ts': "import { defineStore } from 'pinia';\nexport const useAuthStore = defineStore({\n  id: 'auth',\n  state: () => ({ token: '' }),\n  actions: {\n    getMenu() { return 1; },\n  },\n});\n",
      'chatStore.ts': "import { defineStore } from 'pinia';\nexport const useChatStore = defineStore('chat', () => {\n  const getList = async () => { return []; };\n  return { getList };\n});\n",
      'init.ts': "import { useAuthStore } from './authStore';\nimport { useChatStore } from './chatStore';\nexport function init() {\n  const authStore = useAuthStore();\n  const chatStore = useChatStore();\n  authStore.getMenu();\n  chatStore.getList();\n}\n",
    },
    edge: { source: 'init', target: 'getMenu', synthesizedBy: 'pinia-store' },
    meetingEdit: { 'authStore.ts': "import { defineStore } from 'pinia';\nexport const useAuthStore = defineStore({\n  id: 'auth',\n  state: () => ({ token: '' }),\n  actions: {\n    getMenuLater() { return 1; },\n  },\n});\n" },
  },
  // vuex-dispatch-synthesizer.test.ts: a namespaced dispatch onto the module's action.
  vuexEdges: {
    files: {
      'store/modules/user.js': "export default {\n  namespaced: true,\n  state: { token: '' },\n  mutations: {\n    SET_TOKEN(state, t) { state.token = t; },\n  },\n  actions: {\n    login({ commit }, info) {\n      commit('SET_TOKEN', info.token);\n    },\n  },\n};\n",
      'app.js': "import store from './store';\nexport function bootstrap() {\n  store.dispatch('user/login', { token: 'x' });\n}\n",
    },
    edge: { source: 'bootstrap', target: 'login', synthesizedBy: 'vuex-dispatch' },
    meetingEdit: { 'app.js': "import store from './store';\nexport function start() {\n  store.dispatch('user/login', { token: 'x' });\n}\n" },
    meetingPartitions: ['app.js'],
  },
  // celery-dispatch-synthesizer.test.ts: a .delay() onto the decorated task.
  celeryEdges: {
    files: {
      'tasks.py': 'from celery import shared_task\n\n\n@shared_task\ndef send_email(to):\n    return to\n\n\n@shared_task\ndef crunch(n):\n    return n * 2\n',
      'views.py': 'from tasks import send_email\n\n\ndef handle_request(req):\n    send_email.delay(req.addr)\n',
      'jobs.py': 'from tasks import crunch\n\n\ndef nightly():\n    crunch.delay(5)\n',
    },
    edge: { source: 'handle_request', target: 'send_email', synthesizedBy: 'celery-dispatch' },
    meetingEdit: { 'views.py': 'from tasks import crunch\n\n\ndef handle_request(req):\n    crunch.delay(req.addr)\n' },
  },
  // shared-c-fnptr-synthesis-sync.test.ts: a call through a struct's function pointer onto the function registered in it.
  cFnPtrEdges: {
    files: {
      'slot.c': 'struct slot { int (*handle)(void); };\nint target(void) { return 1; }\nint other_target(void) { return 2; }\nstatic struct slot table[] = { { .handle = target } };\nint dispatch_slot(struct slot *p) { return p->handle(); }\n',
      'lane.c': 'struct lane { int (*run)(void); };\nint lane_target(void) { return 3; }\nstatic struct lane lanes[] = { { .run = lane_target } };\nint dispatch_lane(struct lane *p) { return p->run(); }\n',
    },
    edge: { source: 'dispatch_slot', target: 'target', synthesizedBy: 'fn-pointer-dispatch' },
    meetingEdit: { 'slot.c': 'struct slot { int (*handle)(void); };\nint target(void) { return 1; }\nint other_target(void) { return 2; }\nstatic struct slot table[] = { { .handle = other_target } };\nint dispatch_slot(struct slot *p) { return p->handle(); }\n' },
    meetingPartitions: ['slot.c'],
  },
  // goframe.test.ts: a g.Meta route onto the controller method taking its request type.
  goframeEdges: {
    files: {
      'go.mod': 'module example.com/app\n\nrequire github.com/gogf/gf/v2 v2.7.0\n',
      'api/system/dept.go': 'package system\n\nimport "github.com/gogf/gf/v2/frame/g"\n\ntype DeptSearchReq struct {\n\tg.Meta   `path:"/dept/list" method:"get"`\n\tDeptName string\n}\ntype DeptSearchRes struct {\n\tList []string\n}\n\ntype DeptAddReq struct {\n\tg.Meta `path:"/dept/add" method:"post"`\n\tName   string\n}\ntype DeptAddRes struct{}\n',
      'internal/controller/dept.go': 'package controller\n\nimport (\n\t"context"\n\n\t"example.com/app/api/system"\n)\n\ntype sysDeptController struct{}\n\nfunc (c *sysDeptController) List(ctx context.Context, req *system.DeptSearchReq) (res *system.DeptSearchRes, err error) {\n\treturn\n}\n\nfunc (c *sysDeptController) Add(ctx context.Context, req *system.DeptAddReq) (res *system.DeptAddRes, err error) {\n\treturn\n}\n',
    },
    edge: { source: 'GET /dept/list', target: 'List', synthesizedBy: 'goframe-route' },
    meetingEdit: { 'api/system/dept.go': 'package system\n\nimport "github.com/gogf/gf/v2/frame/g"\n\ntype DeptSearchReq struct {\n\tg.Meta   `path:"/dept/search" method:"get"`\n\tDeptName string\n}\ntype DeptSearchRes struct {\n\tList []string\n}\n\ntype DeptAddReq struct {\n\tg.Meta `path:"/dept/add" method:"post"`\n\tName   string\n}\ntype DeptAddRes struct{}\n' },
  },
  // go-func-field-dispatch.test.ts: a call through a func field onto the function stored in it.
  goFuncFieldEdges: {
    files: {
      'go.mod': 'module example.com/runs\n\ngo 1.22\n',
      'job.go': 'package runs\n\ntype Job struct{ fn func() int }\n\nfunc Handler() int { return 1 }\nfunc Fallback() int { return 2 }\nfunc newJob() *Job { return &Job{fn: Handler} }\nfunc (j *Job) Run() int { return j.fn() }\n',
      'task.go': 'package runs\n\ntype Task struct{ cb func() int }\n\nfunc Work() int { return 3 }\nfunc newTask() *Task { return &Task{cb: Work} }\nfunc (t *Task) Do() int { return t.cb() }\n',
    },
    edge: { source: 'Run', target: 'Handler', synthesizedBy: 'go-func-field' },
    meetingEdit: { 'job.go': 'package runs\n\ntype Job struct{ fn func() int }\n\nfunc Handler() int { return 1 }\nfunc Fallback() int { return 2 }\nfunc newJob() *Job { return &Job{fn: Fallback} }\nfunc (j *Job) Run() int { return j.fn() }\n' },
  },
  // expo-router.test.ts: a helper whose return literals are the screens router.replace opens.
  expoRouterReturnEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'app', dependencies: { expo: '52.0.0', 'expo-router': '4.0.0', react: '18.2.0' } }),
      'src/app/_layout.tsx': 'export default function Layout() { return null }\n',
      'src/app/index.tsx': 'export default function Home() { return null }\n',
      'src/app/welcome.tsx': 'export default function Welcome() { return null }\n',
      'src/services/post-login.ts': "export const resolvePostLoginRoute = async () => {\n  return (await seen()) ? '/' : '/welcome'\n}\nasync function seen() { return true }\n",
      'src/services/login.ts': "import { router } from 'expo-router'\nimport { resolvePostLoginRoute } from './post-login'\nexport async function finishLogin() {\n  router.replace(await resolvePostLoginRoute())\n}\n",
    },
    edge: { source: 'resolvePostLoginRoute', target: '/welcome', kind: 'navigates', synthesizedBy: 'expo-router-return' },
    meetingEdit: { 'src/services/post-login.ts': "export const resolvePostLoginRoute = async () => {\n  return (await seen()) ? '/' : '/'\n}\nasync function seen() { return true }\n" },
    meetingPartitions: ['src/services/login.ts'],
  },
  // nextjs.test.ts: a <Link href> navigates from the component that renders it.
  nextLinkEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'site', dependencies: { next: '15.0.0', react: '19.0.0' } }),
      'app/layout.tsx': 'export default function RootLayout({ children }) {\n  return children\n}\n',
      'app/page.tsx': "import Link from 'next/link'\nexport default function Home() {\n  return <Link href=\"/users\">Users</Link>\n}\n",
      'app/users/page.tsx': 'export default function UsersPage() {\n  return null\n}\n',
      'app/login/page.tsx': 'export default function LoginPage() {\n  return null\n}\n',
    },
    edge: { source: 'Home', target: '/users', kind: 'navigates', synthesizedBy: 'next-link' },
    meetingEdit: { 'app/page.tsx': "import Link from 'next/link'\nexport default function Home() {\n  return <Link href=\"/login\">Log in</Link>\n}\n" },
    meetingPartitions: ['app/page.tsx'],
  },
  // nextjs-proxy.test.ts: each route a proxy's config.matcher accepts calls the proxy first.
  nextProxyEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' } }),
      'app/page.tsx': 'export default function Home() {\n  return null\n}\n',
      'app/dashboard/page.tsx': 'export default function Dashboard() {\n  return null\n}\n',
      'proxy.ts': "export function proxy(request) {\n  return undefined\n}\n\nexport const config = {\n  matcher: ['/dashboard'],\n}\n",
    },
    edge: { source: '/dashboard', target: 'proxy', kind: 'calls', synthesizedBy: 'next-proxy' },
    meetingEdit: { 'proxy.ts': "export function proxy(request) {\n  return undefined\n}\n\nexport const config = {\n  matcher: ['/'],\n}\n" },
    meetingPartitions: ['app:'],
  },
  // shared-react-router-synthesis.test.ts: a <Link to> navigates onto the <Route path> it names.
  reactRouterLinkEdges: {
    files: {
      'package.json': JSON.stringify({ dependencies: { react: '18.2.0', 'react-router-dom': '6.22.0' } }),
      'routes.tsx': "import { Route, Routes } from 'react-router-dom';\nexport function AppRoutes() { return <Routes>\n  <Route path=\"/alpha\" element={<div />} />\n  <Route path=\"/zulu\" element={<div />} />\n</Routes>; }\n",
      'Menu.tsx': "import { Link } from 'react-router-dom';\nexport function Menu() { return <>\n  <Link to=\"/zulu\" />\n  <Link to=\"/alpha\" />\n</>; }\n",
    },
    edge: { source: 'Menu', target: '/zulu', synthesizedBy: 'react-router-link' },
    meetingEdit: { 'Menu.tsx': "import { Link } from 'react-router-dom';\nexport function Menu() { return <>\n  <Link to=\"/alpha\" />\n</>; }\n" },
  },
  // tanstack-router.test.ts: a <Link to> onto the file route it names.
  tanstackLinkEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', '@tanstack/react-router': '1.0.0' } }),
      'src/routes/index.tsx': "import { createFileRoute, Link } from '@tanstack/react-router'\nexport const Route = createFileRoute('/')({ component: IndexComponent })\nfunction IndexComponent() {\n  return <Link to=\"/login\">Sign in</Link>\n}\n",
      'src/routes/login.tsx': "import { createFileRoute } from '@tanstack/react-router'\nexport const Route = createFileRoute('/login')({ component: LoginComponent })\nfunction LoginComponent() {\n  return <div>Login</div>\n}\n",
      'src/routes/about.tsx': "import { createFileRoute } from '@tanstack/react-router'\nexport const Route = createFileRoute('/about')({ component: AboutComponent })\nfunction AboutComponent() {\n  return <div>About</div>\n}\n",
    },
    edge: { source: 'IndexComponent', target: '/login', kind: 'navigates', synthesizedBy: 'tanstack-link' },
    meetingEdit: { 'src/routes/index.tsx': "import { createFileRoute, Link } from '@tanstack/react-router'\nexport const Route = createFileRoute('/')({ component: IndexComponent })\nfunction IndexComponent() {\n  return <Link to=\"/about\">About</Link>\n}\n" },
    meetingPartitions: ['src/routes/index.tsx'],
  },
  // vue-router.test.ts: a <RouterLink to> onto the Vue route it names (in a JSX component, so no Vue file gates a c4 pass).
  vueRouterLinkEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'app', dependencies: { vue: '3.4.0', 'vue-router': '4.3.0' } }),
      'src/router/index.js': 'import { createRouter, createWebHistory } from "vue-router"\nconst router = createRouter({\n  history: createWebHistory(),\n  routes: [\n    { name: "home", path: "/", component: () => import("../views/Home.jsx") },\n    { name: "login", path: "/login", component: () => import("../views/Login.jsx") },\n    { name: "about", path: "/about", component: () => import("../views/About.jsx") }\n  ]\n})\nexport default router\n',
      'src/views/Home.jsx': 'export default function Home() {\n  return <RouterLink to="/login">Sign in</RouterLink>\n}\n',
      'src/views/Login.jsx': 'export default function Login() {\n  return <div>Login</div>\n}\n',
      'src/views/About.jsx': 'export default function About() {\n  return <div>About</div>\n}\n',
    },
    edge: { source: 'Home', target: '/login', kind: 'navigates', synthesizedBy: 'vue-router-link' },
    meetingEdit: { 'src/views/Home.jsx': 'export default function Home() {\n  return <RouterLink to="/about">About</RouterLink>\n}\n' },
    meetingPartitions: ['src/views/Home.jsx'],
  },
  // angular-router.test.ts: a component's template renders the child component its selector names.
  angularTemplateEdges: {
    files: {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@angular/core': '17.0.0', '@angular/router': '17.0.0' } }),
      'src/app/card.component.ts': "import { Component } from '@angular/core';\n@Component({ selector: 'app-card', template: '<div>card</div>' })\nexport class CardComponent {}\n",
      'src/app/panel.component.ts': "import { Component } from '@angular/core';\n@Component({ selector: 'app-panel', template: '<div>panel</div>' })\nexport class PanelComponent {}\n",
      'src/app/home.component.ts': "import { Component } from '@angular/core';\n@Component({ selector: 'app-home', template: '<app-card></app-card>' })\nexport class HomeComponent {}\n",
    },
    edge: { source: 'HomeComponent', target: 'CardComponent', synthesizedBy: 'angular-template' },
    meetingEdit: { 'src/app/home.component.ts': "import { Component } from '@angular/core';\n@Component({ selector: 'app-home', template: '<app-panel></app-panel>' })\nexport class HomeComponent {}\n" },
    meetingPartitions: ['src/app/home.component.ts'],
  },
};
