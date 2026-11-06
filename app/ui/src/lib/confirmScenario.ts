// src/lib/confirmScenario.ts
// 确认场景语义的纯决策层（U2 确认政策分类学的前端口径）。
//
// 后端在确认停点（router._build_confirm_meta）把场景语义随 tool_result 帧带来，
// 字段名与后端 meta 键一一对应：
//   confirmReason / scenarioTags / confirmationClass / allowAlways / handoff
//
// 这里只放"渲染决策"的纯函数——组件层（ConfirmScenarioCard）只消费结论，
// tier1 测试锁死这里的边界形态（与 mediaPreview / goalStages 同一纪律）。
// 零依赖：不 import react / store / i18n，node 环境可直接单测。

/** ToolCall 里与本决策层相关的字段（结构子集，便于单测构造最小入参）。 */
export interface ConfirmScenarioFields {
  riskLevel?: 'low' | 'medium' | 'high' | 'critical'
  commandGuard?: { flags: string[] } & Record<string, unknown>
  confirmReason?: string
  scenarioTags?: string[]
  confirmationClass?: string
  allowAlways?: boolean
  handoff?: boolean
}

/** 命令分级旗标 → 人话文案。键名与后端 flags 对齐（kebab → camel 走 i18n）。 */
export const GUARD_FLAG_META: Record<string, { key: string; fallback: string }> = {
  'network-egress': { key: 'networkEgress', fallback: '访问网络' },
  'fs-destructive': { key: 'fsDestructive', fallback: '删除文件' },
  'system-state': { key: 'systemState', fallback: '改动系统状态' },
  'remote-code-exec': { key: 'remoteCodeExec', fallback: '运行来历不明的程序' },
  'privilege-escalation': { key: 'privilegeEscalation', fallback: '使用管理员权限' },
  'persistence': { key: 'persistence', fallback: '设置开机自启' },
  'process-kill': { key: 'processKill', fallback: '结束进程' },
  'credential-access': { key: 'credentialAccess', fallback: '触碰密码凭据' },
}

/** 这些旗标意味着"后果可能不可逆"——「以后都允许」不该出现在这类确认上。 */
export const ONE_SHOT_ONLY_FLAGS: string[] = [
  'remote-code-exec', 'fs-destructive', 'system-state', 'persistence', 'credential-access',
]

/**
 * 场景标签 → chip 文案。键名与后端 gui_action_classifier.SCENARIO_TAGS 逐字
 * 对齐（snake → camel 走 i18n），fallback 是中文兜底（i18n.ts 不动）：
 * deletion→删除、credential→凭据、finance→支付、third_party_comm→对外发送、
 * system_security→系统安全、captcha→验证码、software_install→安装、
 * sensitive_transmission→敏感外传、medical→医疗。
 */
export const SCENARIO_TAG_META: Record<string, { key: string; fallback: string }> = {
  'deletion': { key: 'deletion', fallback: '删除' },
  'credential': { key: 'credential', fallback: '凭据' },
  'finance': { key: 'finance', fallback: '支付' },
  'third_party_comm': { key: 'thirdPartyComm', fallback: '对外发送' },
  'system_security': { key: 'systemSecurity', fallback: '系统安全' },
  'captcha': { key: 'captcha', fallback: '验证码' },
  'software_install': { key: 'softwareInstall', fallback: '安装' },
  'sensitive_transmission': { key: 'sensitiveTransmission', fallback: '敏感外传' },
  'medical': { key: 'medical', fallback: '医疗' },
}

/** 「以后都允许」按钮在这次确认上的状态。hidden = 既有隐藏规则（critical / 不可逆旗标）。 */
export type AlwaysAllowState = 'hidden' | 'disabled' | 'enabled'

/**
 * 「以后都允许」按钮状态（渲染决策的唯一真相源）。
 *   · critical / 不可逆旗标 → hidden（既有行为，原样保留）；
 *   · allowAlways === false → disabled（必弹场景/移交类，后端不接受持久预批准）；
 *   · 字段省略 / true → enabled（与现状一致）。
 */
export function alwaysAllowState(toolCall: ConfirmScenarioFields): AlwaysAllowState {
  if (toolCall.riskLevel === 'critical') return 'hidden'
  const flags = toolCall.commandGuard?.flags || []
  if (flags.some((f) => ONE_SHOT_ONLY_FLAGS.includes(f))) return 'hidden'
  if (toolCall.allowAlways === false) return 'disabled'
  return 'enabled'
}

/** handoff 卡不响应 Enter 批准——批准路径对移交类动作根本不存在。 */
export function enterApproves(toolCall: ConfirmScenarioFields): boolean {
  return toolCall.handoff !== true
}

/** 卡片形态：handoff → 接管提示卡（被拒，无批准按钮）；否则 → 审批条（待确认）。 */
export function confirmVariant(toolCall: ConfirmScenarioFields): 'takeover' | 'approval' {
  return toolCall.handoff === true ? 'takeover' : 'approval'
}

/** 工具调用是否带确认场景语义（回归哨兵：无新字段 → 全部走现状分支）。 */
export function hasScenarioSemantics(toolCall: ConfirmScenarioFields): boolean {
  return toolCall.confirmReason !== undefined
    || toolCall.scenarioTags !== undefined
    || toolCall.confirmationClass !== undefined
    || toolCall.allowAlways !== undefined
    || toolCall.handoff !== undefined
}

/** 场景标签 → chip 渲染数据（未知标签跳过——宁可少一块 chip，不显示 raw key）。 */
export function scenarioChips(
  tags: string[] | undefined,
): { tag: string; key: string; label: string }[] {
  return (tags || [])
    .map((tag) => ({ tag, meta: SCENARIO_TAG_META[tag] }))
    .filter((x): x is { tag: string; meta: { key: string; fallback: string } } => !!x.meta)
    .map(({ tag, meta }) => ({ tag, key: meta.key, label: meta.fallback }))
}
