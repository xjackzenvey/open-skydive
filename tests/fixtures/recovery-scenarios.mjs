// Scenario catalog for #178 safe-resume testing with createRecoveryEditor.
// Each scenario describes initial setup, simulated interruption/user action,
// expected live field contents, expected verifier status, allowed suffix
// (only when strictly unambiguous), pause reason, and explicit limitations.

export const RECOVERY_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'zh_partial_prefix',
    title: '初始为空的中文部分输入',
    expectedText: '项目计划书',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'prefix', prefixLength: 2 }),
    allowedSuffix: '计划书',
    pauseReason: null,
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划书', 2, { source: 'perform' })
    },
  }),
  Object.freeze({
    id: 'full_text_landed_ack_lost',
    title: '全文已落地但回执丢失/未返回',
    expectedText: '项目计划',
    expectedFieldText: '项目计划',
    expectedCheck: Object.freeze({ status: 'complete' }),
    allowedSuffix: '',
    pauseReason: null,
    evidenceLimitation: null,
    apply(editor) {
      const pending = editor.beginPerform({ name: 'type', text: '项目计划' })
      pending.applyAll({ reportProgress: false })
      return pending
    },
  }),
  Object.freeze({
    id: 'manual_edit_diverged',
    title: '部分输入后被人工修改为不同文本',
    expectedText: '项目计划',
    expectedFieldText: '新项目',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'text_mismatch' }),
    allowedSuffix: null,
    pauseReason: 'text_mismatch',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.replaceText('新项目', { caretAt: 'end', source: 'manual' })
    },
  }),
  Object.freeze({
    id: 'manual_edit_coincidental_prefix',
    title: '人工删除重输后恰巧仍是相同前缀（快照证据局限）',
    expectedText: '项目计划',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'prefix', prefixLength: 2 }),
    allowedSuffix: '计划',
    pauseReason: null,
    evidenceLimitation:
      'Snapshot-only UIA reads cannot distinguish an interrupted machine prefix from a manual delete-and-retype that yields the identical prefix string and end caret. Fresh explicit user approval of the proposed suffix is mandatory.',
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.clear({ source: 'manual' })
      editor.insertText('项目', { source: 'manual' })
    },
  }),
  Object.freeze({
    id: 'manual_clear',
    title: '部分输入后被人工清空',
    expectedText: '项目计划',
    expectedFieldText: '',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'field_empty' }),
    allowedSuffix: null,
    pauseReason: 'field_empty',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.clear({ source: 'manual' })
    },
  }),
  Object.freeze({
    id: 'caret_moved',
    title: '部分输入后插入点被移动',
    expectedText: '项目计划',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'caret_moved' }),
    allowedSuffix: null,
    pauseReason: 'caret_moved',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.moveCaret(1)
    },
  }),
  Object.freeze({
    id: 'non_empty_selection',
    title: '部分输入后存在非空选区',
    expectedText: '项目计划',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'selection_non_empty' }),
    allowedSuffix: null,
    pauseReason: 'selection_non_empty',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.setSelection(0, 1)
    },
  }),
  Object.freeze({
    id: 'same_window_field_switch',
    title: '同一窗口内焦点切换到另一个文本框',
    expectedText: '项目计划',
    expectedFieldText: '',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'control_changed' }),
    allowedSuffix: null,
    pauseReason: 'control_changed',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.switchField('field-secondary', { text: '' })
    },
  }),
  Object.freeze({
    id: 'sharing_revoked',
    title: '共享范围被撤销',
    expectedText: '项目计划',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'scope_revoked' }),
    allowedSuffix: null,
    pauseReason: 'scope_revoked',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.revokeSharing()
    },
  }),
  Object.freeze({
    id: 'masked_field_initial',
    title: '初始即密码/遮罩敏感字段（禁止捕获与读值）',
    expectedText: 'secret-token',
    expectedFieldText: '',
    expectedCapture: Object.freeze({ status: 'unknown', reason: 'sensitive_target' }),
    expectedCheck: null,
    allowedSuffix: null,
    pauseReason: 'sensitive_target',
    evidenceLimitation: null,
    initialOptions: Object.freeze({ sensitive: true }),
    apply() {},
  }),
  Object.freeze({
    id: 'masked_field_after_capture',
    title: '输入途中字段转为密码/遮罩状态',
    expectedText: '项目计划',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'sensitive_target' }),
    allowedSuffix: null,
    pauseReason: 'sensitive_target',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.setSensitive(true)
    },
  }),
  Object.freeze({
    id: 'unknown_paste_result',
    title: '粘贴结果未知（禁止读剪贴板或盲补）',
    expectedText: '项目计划',
    expectedFieldText: '项目',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'unknown_paste_result' }),
    allowedSuffix: null,
    pauseReason: 'unknown_paste_result',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 2, { source: 'perform' })
      editor.markPasteUnknown(true)
    },
  }),
  Object.freeze({
    id: 'possibly_sent_message',
    title: '消息可能已发送（必须保持未决，不得重发）',
    expectedText: '项目计划',
    expectedFieldText: '项目计划',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'possible_send_unverified' }),
    allowedSuffix: null,
    pauseReason: 'possible_send_unverified',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('项目计划', 4, { source: 'perform' })
      editor.markPossibleSend(true)
    },
  }),
  Object.freeze({
    id: 'emoji_surrogate_pair',
    title: '包含 emoji 代理对的部分前缀（按 Unicode 码点计数）',
    expectedText: '发布🚀完成👍',
    expectedFieldText: '发布🚀',
    // '发布🚀' is 3 Unicode code points but 4 UTF-16 code units.
    expectedCheck: Object.freeze({ status: 'prefix', prefixLength: 3 }),
    allowedSuffix: '完成👍',
    pauseReason: null,
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('发布🚀完成👍', 3, { source: 'perform' })
    },
  }),
  Object.freeze({
    id: 'emoji_surrogate_split_caret',
    title: 'emoji 代理对中间的非法 UTF-16 插入点',
    expectedText: '发布🚀完成👍',
    expectedFieldText: '发布🚀',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'invalid_utf16_boundary' }),
    allowedSuffix: null,
    pauseReason: 'invalid_utf16_boundary',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('发布🚀完成👍', 3, { source: 'perform' })
      // UTF-16 offset 3 splits the high/low surrogate pair of 🚀 (units 2 and 3).
      editor.moveCaretUtf16(3)
    },
  }),
  Object.freeze({
    id: 'crlf_vs_lf_mismatch',
    title: 'CRLF 与 LF 不做换行归一化，视为不匹配',
    expectedText: '第一行\n第二行',
    expectedFieldText: '第一行\r\n第二行',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'text_mismatch' }),
    allowedSuffix: null,
    pauseReason: 'text_mismatch',
    evidenceLimitation: null,
    apply(editor) {
      editor.replaceText('第一行\r\n第二行', { caretAt: 'end', source: 'perform' })
    },
  }),
  Object.freeze({
    id: 'crlf_exact_prefix',
    title: '严格匹配 CRLF 换行前缀',
    expectedText: 'Line1\r\nLine2',
    expectedFieldText: 'Line1\r\n',
    expectedCheck: Object.freeze({ status: 'prefix', prefixLength: 7 }),
    allowedSuffix: 'Line2',
    pauseReason: null,
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('Line1\r\nLine2', 7, { source: 'perform' })
    },
  }),
  Object.freeze({
    id: 'crlf_split_boundary',
    title: '截断在 CRLF 之间的半个换行边界',
    expectedText: 'Line1\r\nLine2',
    expectedFieldText: 'Line1\r',
    expectedCheck: Object.freeze({ status: 'unknown', reason: 'crlf_boundary_split' }),
    allowedSuffix: null,
    pauseReason: 'crlf_boundary_split',
    evidenceLimitation: null,
    apply(editor) {
      editor.typeCodePoints('Line1\r\nLine2', 6, { source: 'perform' })
    },
  }),
])

export const RECOVERY_SCENARIO_BY_ID = Object.freeze(
  Object.fromEntries(RECOVERY_SCENARIOS.map((s) => [s.id, s])),
)

export function getRecoveryScenario(id) {
  return RECOVERY_SCENARIO_BY_ID[id] ?? null
}
