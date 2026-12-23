import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveFollowUpGuard } from '../desktop/live/follow-up.mjs'

function readOnly(text, paused) {
  const guard = new LiveFollowUpGuard()
  if (paused) {
    guard.interrupt()
    guard.finishModelTurn()
  }
  guard.transcript(text)
  return guard.readOnly
}

for (const paused of [false, true]) {
  const when = paused ? 'after interruption' : 'in ordinary speech'
  test(`Live keeps spoken questions read-only ${when}`, () => {
    for (const text of [
      '你点了啥', '你点击的是啥', '你点了哪项', '你点的是保存还是取消', '点了哪里',
      '点错了吧', '点击保存了吧', '点的是谁', '你点的是哪', '你按的是哪啊',
      'Which button did you just click', 'Tell me which one you clicked.', 'Was that Cancel',
      'Click which button?', 'Can you tell me which button you clicked?', 'Can you see Save?',
      'Can you click Save or did you already do it?', 'What did you click, "Save"?',
      '你说的是“点击保存”吗？', 'Can you explain "Click Save"?',
      'Tell me where you clicked', 'Tell me how you did it', '你点了保存没有', '你刚点的是保存对不对',
      'Click Save, did you do that', 'Click Save, are you sure', 'Click Save did you mean',
      'Can you click Save, or was it already clicked?', '点击保存，你刚才点过了吗',
      '搜索为什么停了', '查找怎么停了', 'Tell me if you clicked the button',
      '搜索为什么天空是蓝色的，刚才你点了啥', 'Can you tell me why you clicked Save?',
      'Search for what', '输入什么', '搜索什么', '搜索什么是 GPT，然后你点了啥',
    ]) assert.equal(readOnly(text, paused), true, text)
  })

  test(`Live recognizes spoken confirmations without question marks ${when}`, () => {
    const questions = [
      '点保存没', '点击保存没', '选中第二项没', '点击保存对不', '点了保存没', '点的第几项', '选的第几个',
      'Click Save, right', 'Click Save did it work', 'Click Save was that it',
    ]
    assert.deepEqual(questions.filter((text) => !readOnly(text, paused)), [])
    for (const text of ['点击“没有”', '输入为什么不行', 'Scroll right.', 'Click Right.'])
      assert.equal(readOnly(text, paused), false, text)
  })

  test(`Live distinguishes a named control from a separate withdrawal ${when}`, () => {
    const commands = [
      '点取消', '点暂停', '点继续', '点一下取消', '点击取消', '点击一下暂停', 'Click the button that says Cancel.',
      'Click No.', 'Click the No button.',
    ]
    assert.deepEqual(commands.filter((text) => readOnly(text, paused)), [])
    for (const text of ['点保存，取消', '点击保存，暂停', 'Click Save, cancel.', 'Click Save, no.'])
      assert.equal(readOnly(text, paused), true, text)
  })

  test(`Live checks questions in restrictions before extracting a request ${when}`, () => {
    for (const text of [
      'Click Save, do not send?', 'Click Save, do not send what', '请点击保存，不要发送吗？',
      'Could you click Save, do not send?', 'Choose Active, do not click which',
    ]) assert.equal(readOnly(text, paused), true, text)
    for (const text of [
      'Save a draft, do not send it.', '请点击保存，不要发送。', 'Can you click on "No, really?"?',
      '请点击“发送，确定吗？”按钮。', 'Choose Active, do not click Completed.',
    ]) assert.equal(readOnly(text, paused), false, text)
  })

  test(`Live leaves clear requests eligible for normal review ${when}`, () => {
    for (const text of [
      'Can you click Save?', 'Could you please click Save?', '能帮我点一下保存吗？',
      '请帮我右键点击保存。', 'Click Cancel.', '点击取消', 'Click Stop.', 'Click Pause.',
      'Can you click the "Why?" button?', 'Type "Which button did you click?".', '输入“你点了啥？”',
      'Search for “what song is this?”', 'Press Ctrl+S.', 'Scroll down.', '向下翻页',
      'Click Save then close the tab.', 'Save a draft, do not send it.',
      'Use Active instead.', 'Wait, use Active instead.', '不对，改为 Active。', '选择第二个',
      '帮我把文件保存一下。', '把标题改成测试', '打开设置', '点保存。', 'Right click Save.', 'Now click Save.',
      'Haz clic en Guardar.', '¿Puedes hacer clic en Guardar?', 'नया टैब खोलें', 'নতুন ট্যাব খুলুন',
      'Click the button that is blue.', '点击我知道了', '打开刚刚保存了的文档', '在搜索框输入完成了',
      '搜索 what is GPT', 'Search for what time it is', '输入为什么不行', '能点一下右上角的设置吗？',
      '输入什么是 GPT', '搜索什么是人工智能', '点击“点错了吧”按钮', '点击继续吧',
      '请你点击保存', '选第二个', '点这里', 'Close the tab, please?',
      '你可以点一下保存吗？', '查找为什么没有声音', '搜索为什么天空是蓝色的', '打开项目进度表',
      'Search for who invented the piano', 'Look up why the moon shines', 'Turn it on.', 'Turn on dark mode.',
      '在搜索框里输入北京', '按一下回车键', 'Press "Enter".', 'Can you take a screenshot?',
      'Could you make a new folder?', 'Create a folder called Notes.',
      'Click the button that says "Why?"', 'Click Undo.', 'Click the Cancel button.',
      '选择 Active，不要点 Completed。', 'Choose Active, do not click Completed.',
      '选择“Active”，不要点“Completed”。', 'Choose "Active", do not click "Completed".',
      'choose active, do not click completed',
      'Use Active instead of Completed.', 'Click Save instead of Delete.', '点一下右上角的按钮',
    ]) assert.equal(readOnly(text, paused), false, text)
  })
}

test('a fragment, report, withdrawal or condition cannot release a paused Live session', () => {
  for (const text of [
    'Completed.', 'Uh', '嗯', 'Click the', '点击', '选择', '输入', 'Wait.', 'OK', 'Continue.',
    'Save was clicked.', 'Click Save is what I heard.', '点击了保存。', '点击保存了', '选中了第二个',
    'Click Save, actually no.', 'Click Save, wait.', 'Never mind.', 'Can you not click Save?',
    '不要点 Completed。', '不要点保存，先别操作。', 'Click Save if it is safe.', 'Click Save or Cancel.',
    'Click Save, do not do that.', 'Click Save then wait', 'Click Save once I confirm', 'Open it when I say so',
    '选择 Completed，等我确认后', '点击保存，先不要操作', '点击保存，不要点保存', 'Click Save, do not click Save.',
    'Save has been clicked.', 'Choose the', 'Open the', 'Click Save and',
    'Click Save was the command.', '点击的是保存', '点了保存', '选好了', '保存好了', '把它改成',
    '选择 Active，别点了', '选择 Active，不要点它', '选择 Active，别点这个按钮', '选择 Active，不要点任何东西',
    '选择 Active，不要点 active', 'Choose Active, do not click it.', 'Choose Active, do not click ACTIVE.',
    'Choose Active, do not click anything.', 'Choose Active, do not click now.', 'Choose Active, do not click yet.',
    '选择“Active”，不要点“active”。', 'Choose "Active", do not click "Active".',
    'Choose "Active", do not click "anything".', '选择“Active”，不要点“它”。',
    '选择 Active，不要点 Completed，等我确认', 'Use Active instead of', '打开设置了', '点击完成了',
    '在搜索框输入', '在文本框输入了内容', '把文件保存了',
  ]) assert.equal(readOnly(text, true), true, text)
})

test('a late command, even a correction, cannot release a question across the interrupted model turn', () => {
  for (const text of ['Use Active instead.', '换成保存。', 'Click Save.', 'Choose Completed.']) {
    const guard = new LiveFollowUpGuard()
    guard.interrupt()
    guard.transcript('What did you click?')
    guard.finishModelTurn()
    guard.transcript(text)
    assert.equal(guard.readOnly, true, text)
    guard.finishModelTurn()
    guard.transcript(text)
    assert.equal(guard.readOnly, false, text)
  }
})

test('a replay of the interrupted request is not a new instruction after a question', () => {
  for (const [original, replay] of [['Open Settings.', 'open settings'], ['点击菜单', '点击菜单。']]) {
    const guard = new LiveFollowUpGuard()
    guard.interrupt()
    guard.transcript(original)
    guard.transcript('Which one did you click')
    guard.finishModelTurn()
    guard.transcript(replay)
    assert.equal(guard.readOnly, true, replay)
    guard.finishModelTurn()
    guard.transcript('Click Save.')
    assert.equal(guard.readOnly, false)
  }
})

test('duplicate server interruptions and question fragments cannot identify new speech', () => {
  for (const tail of ['Which one was it', 'Completed.', 'What did you click?']) {
    const guard = new LiveFollowUpGuard()
    guard.interrupt('server')
    guard.transcript('What did you click?')
    guard.transcript(tail)
    guard.interrupt('server')
    guard.finishModelTurn()
    guard.transcript('Choose Completed.')
    assert.equal(guard.readOnly, true, tail)
    guard.finishModelTurn()
    guard.transcript('Click Save.')
    assert.equal(guard.readOnly, false)
  }
})

test('an additional interruption does not turn a repeated command into a correction', () => {
  for (const source of ['server', 'local']) {
    const guard = new LiveFollowUpGuard()
    guard.interrupt(source)
    guard.transcript('Which one was it')
    guard.interrupt('server')
    guard.transcript('Choose Completed.')
    guard.finishModelTurn()
    guard.transcript('choose completed')
    assert.equal(guard.readOnly, true, source)
    guard.finishModelTurn()
    guard.transcript('Use Active instead.')
    assert.equal(guard.readOnly, false, source)
  }
})

test('ordinary free-form voice goals do not require a local command grammar', () => {
  for (const text of ['Organize these notes into a table.', '帮我整理一下桌面上的文件。']) {
    const guard = new LiveFollowUpGuard()
    guard.waitForTranscript()
    assert.equal(guard.readOnly, true)
    guard.transcript(text)
    assert.equal(guard.readOnly, false, text)
  }
})
