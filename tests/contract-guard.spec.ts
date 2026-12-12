/**
 * 契约守卫：把「下次 dsh 再变时会**静默崩**」的地方钉成测试。
 *
 * 与 `tests/client/remote.spec.ts`（zod 语义/主机样本往返）互补：那里验证
 * 编解码「内容」对不对，这里验证**协议接缝的形状**——类型、wire 名、槽名、
 * 事件词汇、平台模块表、版本门禁。任何一项漂移都意味着宿主升级后插件在
 * 运行时才炸（$mount reject / 参数校验 reject / loader require 失败 /
 * 事件被静默丢弃），而 `tsc` 与既有单测都发现不了。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { gitInfoRemote } from '../src/client/remote.ts'
import { sliceEvents, type SessionLike } from '../src/adapters/dsh/session-log.ts'

/** 读仓库内源码/配置原文（守卫断言的是源文件本身，不是运行结果）。 */
function readRepoFile(relative: string): string {
  return readFileSync(resolve(import.meta.dirname, '..', relative), 'utf8')
}

// ─────────────────────────────────────────────────────────────────────────
// T2.1 类型级：手写 contribution 必须满足真实 typert 协议类型（红队 R9）
// ─────────────────────────────────────────────────────────────────────────

/** 每个端点的合法请求样本（strict codec 必须能解码真实形状）。 */
const REQUEST_SAMPLES: Readonly<Record<string, unknown>> = {
  snapshot: { sessionId: 's1' },
  run: { sessionId: 's1', action: { kind: 'fetch' } },
  query: { sessionId: 's1', query: { kind: 'branches' } },
  storageRead: { file: 'settings.json' },
  storageWrite: { file: 'settings.json', data: '{"version":1}' },
  getPreset: {},
}

/** 每个端点的合法成功/失败结果样本（覆盖全部 result codec）。 */
const RESULT_SAMPLES: Readonly<Record<string, unknown>> = {
  snapshot: { ok: false, error: { code: 'timeout' } },
  run: { ok: false, error: { code: 'git-error', message: 'boom' } },
  query: { ok: false, error: { code: 'not-a-git-repo' } },
  storageRead: { ok: true, value: null },
  storageWrite: { ok: true },
  getPreset: { ok: true, value: null },
}

describe('T2.1 contribution 满足真实 typert 协议类型', () => {
  it('编译期：整表与单条 descriptor 都可赋给真实协议类型', () => {
    // ↓↓↓ 这一句就是红队要求的**编译期守卫**：手写 contribution 一旦与真实
    // typert 协议漂移（字段增删/改名、codec 形状变化、invocation 形状变化），
    // `tsc --noEmit` 立刻失败。不要在这里加 as / 投影 / 逐字段搬运。
    const typed: TypertRemoteContribution = gitInfoRemote
    // 单条也必须是合法 `InvocationDescriptor`（更贴身的红队 R9 断言；整表
    // 赋值已覆盖，这里防某条 descriptor 被局部拓宽/收窄而整表断言漏掉）。
    const first = gitInfoRemote.descriptors[0]
    if (first === undefined) throw new Error('gitInfoRemote has no descriptors')
    const single: InvocationDescriptor = first
    expect(typed.package).toBe('dsh-git-ui')
    expect(typed.descriptors).toHaveLength(6)
    expect(single.method).toBe('snapshot')
  })

  it('每个参数的 codec 都是可调用的 strict create() 工厂，且已无 schema 字段', () => {
    for (const descriptor of gitInfoRemote.descriptors) {
      const request = REQUEST_SAMPLES[descriptor.method]
      expect(request, `no request sample for ${descriptor.method}`).toBeDefined()
      expect(descriptor.parameters.length, `${descriptor.method} should take one request`).toBe(1)
      for (const parameter of descriptor.parameters) {
        const codec = parameter.codec
        expect(codec.mode).toBe('strict')
        expect(codec.typeSymbol.length).toBeGreaterThan(0)
        // typert.remotes.register 校验 typeof create === 'function'；旧写法
        // `schema: <zod实例>` 会让 $mount 直接 reject，这里钉死。
        expect(typeof codec.create).toBe('function')
        expect(Object.hasOwn(codec, 'schema')).toBe(false)
        const schema = codec.create()
        expect(typeof schema.parse).toBe('function')
        expect(() => schema.parse(request), `${descriptor.method} request sample must decode`).not.toThrow()
      }
      // 每条 descriptor 的 result codec 同样必须是 create() 工厂。
      expect(descriptor.result.mode).toBe('strict')
      expect(descriptor.result.typeSymbol.length).toBeGreaterThan(0)
      expect(typeof descriptor.result.create).toBe('function')
      expect(Object.hasOwn(descriptor.result, 'schema')).toBe(false)
      const result = RESULT_SAMPLES[descriptor.method]
      expect(result, `no result sample for ${descriptor.method}`).toBeDefined()
      expect(() => descriptor.result.create().parse(result)).not.toThrow()
    }
  })

  it('strict codec 真的在解码（不是放行一切的 passthrough）', () => {
    const snapshot = gitInfoRemote.descriptors.find((descriptor) => descriptor.method === 'snapshot')
    if (snapshot === undefined) throw new Error('missing snapshot descriptor')
    const parameter = snapshot.parameters[0]
    if (parameter === undefined) throw new Error('missing snapshot parameter')
    // 空对象缺 sessionId → 必须 reject；通过则说明 create() 返回了 passthrough。
    expect(() => parameter.codec.create().parse({})).toThrow()
    expect(() => snapshot.result.create().parse({ ok: 'yes' })).toThrow()
  })
})

// ─────────────────────────────────────────────────────────────────────────
// T2.2 wire 名与 host 形参名一致（防 D5 复发）
//
// dsh SRC 模式用 Function.prototype.toString 反射**方法形参名**作为 wire
// 字段名，且 assertExactArguments 对多余/缺失字段直接报错。所以客户端
// descriptor 的 `wire`（以及 name）必须与 `src/host/index.ts` 的形参名逐项
// 相等；尾随的 `signal` 是 cancellation 槽，不进入 wire args。
// ─────────────────────────────────────────────────────────────────────────

interface HostEndpointDeclaration {
  /** `@Remote('xxx')` 的 wire 方法名。 */
  readonly remote: string
  /** 源码方法名（dsh 反射时也读它做别名映射，此处与 remote 相同）。 */
  readonly method: string
  /** 去掉 TS 类型标注与尾随 signal 后的形参名列表。 */
  readonly params: readonly string[]
}

/** 按顶层逗号切分形参表（泛型/括号内的逗号不切；`=>` 不当作右尖括号）。 */
function splitTopLevel(list: string): readonly string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const char of list) {
    if (char === '>' && current.endsWith('=')) {
      // 箭头函数 `=>`：不是类型闭合，不改变深度。
      current += char
      continue
    }
    if (char === '(' || char === '<' || char === '{' || char === '[') depth += 1
    else if (char === ')' || char === '>' || char === '}' || char === ']') depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '') parts.push(current)
  return parts
}

/** 从一个形参声明里取出参数名（剥掉 `: Type`、`?`、`...`）。 */
function parameterName(declaration: string): string | null {
  const trimmed = declaration.trim()
  if (trimmed === '') return null
  const colon = trimmed.indexOf(':')
  const left = colon === -1 ? trimmed : trimmed.slice(0, colon)
  const name = left.replace(/[?\s]/g, '').replace(/^\.\.\./, '')
  return name === '' ? null : name
}

/** 从 host 源码文本提取每个 `@Remote(...)` 方法的形参名（含类型标注原文解析）。 */
function parseHostRemoteMethods(source: string): readonly HostEndpointDeclaration[] {
  const declarations: HostEndpointDeclaration[] = []
  for (const match of source.matchAll(/@Remote\('([^']+)'\)/g)) {
    const remote = match[1]
    if (remote === undefined) continue
    const markerEnd = (match.index ?? 0) + match[0].length
    const signature = /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(source.slice(markerEnd))
    if (signature === null) {
      throw new Error(`@Remote('${remote}') is not followed by a method signature`)
    }
    const method = signature[1]
    if (method === undefined) throw new Error(`@Remote('${remote}') method name missing`)
    // 从 '(' 之后开始做括号配平扫描，取出完整形参表原文。
    const openIndex = markerEnd + signature[0].length
    let depth = 1
    let cursor = openIndex
    while (cursor < source.length && depth > 0) {
      const char = source[cursor]
      if (char === '(') depth += 1
      else if (char === ')') depth -= 1
      cursor += 1
    }
    if (depth !== 0) throw new Error(`unbalanced parameter list for @Remote('${remote}')`)
    const paramList = source.slice(openIndex, cursor - 1)
    const params = splitTopLevel(paramList)
      .map(parameterName)
      .filter((name): name is string => name !== null)
    // 尾随 signal = 取消槽，typert 不把它放进 wire args（见 InvocationDescriptor.cancellation）。
    if (params.at(-1) === 'signal') params.pop()
    declarations.push({ remote, method, params })
  }
  return declarations
}

describe('T2.2 wire 名与 host 形参名逐项一致', () => {
  const hostMethods = parseHostRemoteMethods(readRepoFile('src/host/index.ts'))

  it('提取出全部 6 个 @Remote 端点', () => {
    expect(hostMethods.map((endpoint) => endpoint.remote)).toEqual([
      'snapshot', 'run', 'query', 'storageRead', 'storageWrite', 'getPreset',
    ])
    // 方法名与 wire 名在本插件里一致（无 alias）。
    for (const endpoint of hostMethods) expect(endpoint.method).toBe(endpoint.remote)
  })

  it('每个端点：descriptor.wire/name 序列 === host 形参名序列（signal 除外）', () => {
    for (const endpoint of hostMethods) {
      const descriptor = gitInfoRemote.descriptors.find((candidate) => candidate.method === endpoint.remote)
      expect(descriptor, `no client descriptor for @Remote('${endpoint.remote}')`).toBeDefined()
      if (descriptor === undefined) continue
      // 这就是 D5 类事故的防线：dsh 按**形参名**生成 wire 字段名，
      // assertExactArguments 对多余字段直接报错。改名/加下划线立刻红。
      expect(descriptor.parameters.map((parameter) => parameter.wire), `${endpoint.remote}.wire`)
        .toEqual(endpoint.params)
      // typert 的缺省规则是「wire 解析为源形参名」，所以两个字段必须同名。
      expect(descriptor.parameters.map((parameter) => parameter.name), `${endpoint.remote}.name`)
        .toEqual(endpoint.params)
    }
  })

  it('getPreset 的 wire 名是 request（与 T4 边界用例呼应）', () => {
    const preset = gitInfoRemote.descriptors.find((descriptor) => descriptor.method === 'getPreset')
    expect(preset?.parameters.map((parameter) => parameter.wire)).toEqual(['request'])
  })

  it('解析器本身可用：形参类型标注/可选标记/signal 都被正确剥除', () => {
    // 自检样例（与 src/host/index.ts 的真实写法同形）：
    const sample = parseHostRemoteMethods(`
      class X {
        @Remote('demo')
        async demo(request: GitRequest, extra?: string, signal?: AbortSignal): Promise<void> {}
      }
    `)
    expect(sample).toEqual([{ remote: 'demo', method: 'demo', params: ['request', 'extra'] }])
  })
})

// ─────────────────────────────────────────────────────────────────────────
// T2.3 slot 名 / 事件词汇
// ─────────────────────────────────────────────────────────────────────────

describe('T2.3 slot 名与事件词汇快照', () => {
  it("header utility slot 常量 === 'conversation.session.header.utilities'", () => {
    const source = readRepoFile('src/contracts/plugin-activation.ts')
    const declaration = /HEADER_UTILITIES_SLOT = '([^']+)'/.exec(source)
    expect(declaration).not.toBeNull()
    // 宿主 slot 名是硬编码字符串契约：拼错不会编译失败，只是 Pill 永不出现在
    // 会话头（宿主 ui-conversation 不认这个 slot）。
    expect(declaration?.[1]).toBe('conversation.session.header.utilities')
    // 常量必须真的被用于注册（不要留下「常量对了但注册用了别的字符串」）。
    expect(source).toContain('name: HEADER_UTILITIES_SLOT')
  })

  it('sliceEvent 覆盖的类型词汇 === 期望 6 个（源码 case 标签 + 行为双证）', () => {
    const source = readRepoFile('src/adapters/dsh/session-log.ts')
    const start = source.indexOf('function sliceEvent(')
    const end = source.indexOf('function isHumanUserSource(')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const cases = [...source.slice(start, end).matchAll(/case '([^']+)':/g)]
      .map((match) => match[1])
      .filter((type): type is string => type !== undefined)
    expect(new Set(cases)).toEqual(new Set(EXPECTED_EVENT_VOCABULARY))

    // 行为侧：每种事件的真样本都必须产出对应切片（漏一种 = 该 turn 数据沉默丢失）。
    const session: SessionLike = {
      seq: 6,
      snapshotEvents: () => [
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
        { type: 'tool/call', seq: 2, time: 1100, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"a"}' } },
        { type: 'tool/result', seq: 3, time: 1200, data: { turn: 1, message: { toolCallId: 'c1' } } },
        { type: 'turn/end', seq: 4, time: 1300, data: { turn: 1 } },
        { type: 'session/end-seed', seq: 5, time: 1400, data: { inherited: true } },
        {
          type: 'user/message', seq: 6, time: 1500,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '改登录' }] },
        },
        // 词汇外事件必须被丢弃（不然把无关事件塞进 turn 折叠）。
        { type: 'working-directory/change', seq: 7, time: 1600, data: { cwd: '/repo' } },
        { type: 'assistant/message', seq: 8, time: 1700, data: { turn: 1 } },
      ],
    }
    expect(new Set(sliceEvents(session).map((slice) => slice.type)))
      .toEqual(new Set(EXPECTED_EVENT_VOCABULARY))
  })
})

/** 期望的事件词汇（`turn` 折叠 + 叙事 + seed 切点的全部输入）。 */
const EXPECTED_EVENT_VOCABULARY = [
  'turn/start',
  'turn/end',
  'tool/call',
  'tool/result',
  'session/end-seed',
  'user/message',
] as const

// ─────────────────────────────────────────────────────────────────────────
// T2.4 版本门禁自洽
//
// 刻意不引入 `semver` devDep（本仓库 peers 不走自动安装，见 pnpm-workspace.yaml；
// 已有测试不依赖它）。因此这里只断言**字符串完全一致**，并写清上界语义：
//   - `>=0.2.1-alpha.4`：rc.5 之前的 alpha 也支持（迁移期兼容旧宿主）；
//   - `<0.2.3-0`：semver 里 `0.2.3-0` 是 0.2.3 的**第一个** prerelease
//     标识符，`0.2.3-alpha.4 > 0.2.3-0`，因此上界把 0.2.3 的一切版本挡在
//     外面（含 prerelease）。若写成 `<0.3.0`，在 includePrerelease 语义下
//     `0.2.3-alpha.4` 会被放行——而 rc.5 → 0.2.3 的 API 可能已再变。
// ─────────────────────────────────────────────────────────────────────────

interface PackageManifest {
  readonly engines?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
}

describe('T2.4 版本门禁（engines.dsh 与 dsh peers 完全一致）', () => {
  const manifest = JSON.parse(readRepoFile('package.json')) as PackageManifest
  const SUPPORTED_DSH_RANGE = '>=0.2.1-alpha.4 <0.2.3-0'

  it('engines.dsh 等于声明的支持区间', () => {
    expect(manifest.engines?.dsh).toBe(SUPPORTED_DSH_RANGE)
  })

  it('每个 @deepseek-ai/dsh-* peer 的 range 字符串与 engines.dsh 完全一致', () => {
    const dshPeers = Object.entries(manifest.peerDependencies ?? {})
      .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    // 只改一处 range（engines 或某个 peer）是典型的半升级事故：宿主解析
    // peer 时报错、或在兼容区间外装上后运行时炸。逐项钉死。
    expect(dshPeers.length).toBeGreaterThan(0)
    for (const [name, range] of dshPeers) {
      expect(range, `${name} peer range must equal engines.dsh`).toBe(manifest.engines?.dsh)
    }
  })

  it('上界锚在 0.2.3-0（挡掉 0.2.3 的 prerelease），不是 <0.3.0', () => {
    const range = manifest.engines?.dsh ?? ''
    const upper = range.split(' ').find((part) => part.startsWith('<'))
    expect(upper).toBe('<0.2.3-0')
    // 反例守卫：<0.3.0 会放行 0.2.3-alpha.4（includePrerelease 语义）。
    expect(range).not.toContain('<0.3.0')
  })

  it('已安装的真实类型版本落在支持区间内（0.2.2-rc.5），且 cordis 自洽', () => {
    // 手工核对：0.2.2-rc.5 >= 0.2.1-alpha.4 且 < 0.2.3-0（无 semver 依赖，
    // 由 range 字符串上/下界直接决定；devDep 升级到区间外时此断言会提醒改 range）。
    expect(manifest.devDependencies?.['@deepseek-ai/dsh-typert-protocol']).toBe('0.2.2-rc.5')
    // cordis peer 是精确 minor 区间：devDep 必须就是该区间的基准版本。
    const cordisPeer = manifest.peerDependencies?.['@deepseek-ai/cordis']
    const cordisDev = manifest.devDependencies?.['@deepseek-ai/cordis']
    expect(cordisPeer).toBe(`~${cordisDev ?? ''}`)
  })
})
