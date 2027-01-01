/** 各组测试共用的界面操作。选择器集中在这里，界面调整时只改一处。 */

/** 打开设置窗口。窄屏时先打开侧栏抽屉。 */
export async function openSettings(page) {
  if (page.viewportSize().width <= 760) {
    await page.locator('button[aria-label="打开话题列表"]').click()
    await page.locator('.ch-side.is-open').waitFor()
  }
  await page.locator('button[aria-label="设置"]').click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.waitFor({ state: 'visible' })
  return dialog
}

export async function closeSettings(page) {
  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.locator('button[aria-label="关闭设置"]').click()
  await dialog.waitFor({ state: 'hidden' })
}

/** 点「拉取模型」并返回打开的选择窗口。 */
export async function openPicker(page) {
  await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '拉取模型', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '选择模型' })
  await picker.waitFor({ state: 'visible' })
  return picker
}

/** 拉取后选中列出的全部模型。 */
export async function pullModels(page) {
  const picker = await openPicker(page)
  const all = picker.getByRole('button', { name: '全选', exact: true })
  if (await all.count()) await all.click()
  await picker.getByRole('button', { name: '确定' }).click()
  await picker.waitFor({ state: 'hidden' })
  await page.locator('.sp-note.is-ok', { hasText: /^已添加 \d+ 个模型$|^模型列表没有变化$/ }).waitFor({ state: 'visible' })
}

/** 打开助手列表并返回浮层。 */
export async function openAssistants(page) {
  await page.getByRole('button', { name: /^切换助手，当前/ }).click()
  const list = page.getByRole('dialog', { name: '切换助手' })
  await list.waitFor({ state: 'visible' })
  return list
}

export async function chooseAssistant(page, name) {
  const list = await openAssistants(page)
  await list.locator('.ch-asst-main', { hasText: name }).click()
  await list.waitFor({ state: 'hidden' })
}

export async function currentAssistant(page) {
  return (await page.locator('.ch-asst-current .ch-asst-name').innerText()).trim()
}

/** 在输入框下方切换对话模式（接受 'chat' | 'gemini' 或短/长标签）。 */
export async function chooseMode(page, mode) {
  const label = mode === 'gemini' || mode === '写作模式' || mode === '写作' ? '写作模式' : '普通对话'
  await page.locator('button.ch-mode').click()
  const dialog = page.getByRole('dialog', { name: '对话模式' })
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByRole('menuitemradio', { name: new RegExp(`^${label}`) }).click()
  await dialog.waitFor({ state: 'hidden' })
}

/** 在「更多操作」中选择删除，返回打开的确认框。 */
export async function askDeleteMessage(page, message) {
  await message.locator('button[aria-label="更多操作"]').click()
  await page.getByRole('menuitem', { name: '删除消息' }).click()
  const dialog = page.locator('dialog.sp-confirm[open]')
  await dialog.waitFor({ state: 'visible' })
  return dialog
}

/** 点应用内确认框的确认按钮。 */
export async function acceptConfirm(page, action) {
  const dialog = page.locator('dialog.sp-confirm[open]')
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByRole('button', { name: action, exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
}

/** 让随后打开的页面并排显示多个回答，相当于之前点过「并排」。 */
export async function preferSideBySide(context) {
  await context.addInitScript(() => {
    if (!location.protocol.startsWith('http')) return
    const prefs = JSON.parse(localStorage.getItem('sprig:prefs') ?? '{}')
    if (!prefs.answers) localStorage.setItem('sprig:prefs', JSON.stringify({ ...prefs, answers: 'side' }))
  })
}

/** 版本切换器上的数字，如 `2/3`。 */
export async function versionNumber(scope) {
  return (await scope.locator('.ch-ver-num').innerText()).replaceAll(/\s/g, '')
}

export async function waitIdle(page) {
  await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
  await page.locator('article.ch-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
}

export async function sendAndWait(page, text) {
  await page.locator('form.ch-compose textarea').fill(text)
  await page.locator('button.ch-send[aria-label="发送"]').click()
  await waitIdle(page)
}
