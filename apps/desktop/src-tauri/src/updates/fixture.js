// Embedded only by update-fixture. Drive the actual settings component in WKWebView.
if (!window.__upgradeScenario && document.querySelector('.sidebar-footer button')) {
  window.__upgradeScenario = true
  ;(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
    const step = name => { location.hash = name }
    async function until(find) {
      for (let i = 0; i < 1800; ++i) {
        const result = await find()
        if (result) return result
        await wait(150)
      }
      throw Error('timeout')
    }
    async function click(text) {
      const button = await until(() => [...document.querySelectorAll('button')].find(b => !b.disabled && b.textContent.trim() === text))
      button.click()
      await wait(250)
    }
    const invoke = window.__TAURI_INTERNALS__.invoke
    const status = () => invoke('update_status')
    const phase = value => until(() => document.querySelector(`.update-settings [data-phase="${value}"]`))
    step('connected')
    const {url, token} = await invoke('connection')
    const api = async (path, data) => {
      const response = await fetch(url + '/api/' + path, {headers: {Authorization: `Bearer ${token}`, ...(data && {'Content-Type':'application/json'})},
        ...(data && {method:'POST',body:JSON.stringify(data)})})
      if (!response.ok) throw Error('service')
      return response.json()
    }
    const projectPath = __PROJECT_PATH__
    await click('工作区设置')
    await click('应用更新')
    await until(() => document.querySelector('.update-settings'))
    const initial = await status()
    if (initial.current !== '0.0.1') {
      step('checking-data')
      const snapshot = await api('snapshot')
      const project = snapshot.projects.find(p => p.path === projectPath)
      if (!project || !snapshot.sessions.some(s => s.projectId === project.id) || initial.autoCheck || !initial.autoDownload) throw Error('lost data')
      step('verified')
      return
    }
    step('preferences')
    document.querySelector('[aria-label="自动检查更新"]').click()
    await until(async () => !(await status()).autoCheck)
    step('project')
    const project = await api('projects', {path: projectPath, name:'更新验收'})
    const session = await api(`projects/${project.id}/sessions`, {})
    const scope = { projectId: project.id, sessionId: session.id }
    step('bad-package')
    await click('检查更新')
    await phase('error')
    if ((await status()).error !== 'signature') throw Error('expected invalid signature')
    step('signature-rejected')
    await wait(1000)
    await click('再次检查')
    await phase('ready')
    step('checking-cache')
    await click('检查更新')
    await phase('ready')
    await click('安装并重启')
    await click('稍后再说')
    step('start-work')
    const terminal = await api('terminal/open', {scope, size:{cols:80,rows:24}, taskId:null, revision:0, profile:'shell', confirmed:true})
    await click('安装并重启')
    await click('确认安装并重启')
    await phase('deferred')
    if ((await status()).error !== 'busy') throw Error('expected busy')
    step('busy-rejected')
    await wait(1000)
    await api('terminal/close', {scope, id:terminal.id})
    await wait(1000)
    step('install')
    await click('安装并重启')
    await click('确认安装并重启')
  })().catch(() => { location.hash = 'failed-' + location.hash.slice(1) })
}
