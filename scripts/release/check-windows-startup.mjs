import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import path from 'node:path'

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.RUNNER_OS, 'Windows')
const port = Number(process.argv[2])
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Expected disposable loopback port')
const endpoint = `http://127.0.0.1:${port}`
const deadline = Date.now() + 60_000

function walletOrigin(url) {
  return ['https://tauri.localhost', 'http://tauri.localhost'].includes(URL.parse(url)?.origin)
}

async function connect() {
  while (Date.now() < deadline) {
    let targets = []
    try {
      const response = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(1500) })
      if (response.ok) targets = await response.json()
    } catch {
      // WebView2 publishes its local observation port as the installed app starts.
    }
    const target = targets.find(item => item.type === 'page' && walletOrigin(item.url))
    if (target) {
      const url = new URL(target.webSocketDebuggerUrl)
      assert.ok(url.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(url.hostname)
        && url.port === String(port) && url.pathname.startsWith('/devtools/page/'), 'Unexpected browser target')
      return await new Promise((resolve, reject) => {
        const socket = new WebSocket(url)
        const timeout = setTimeout(() => { socket.close(); reject(new Error('WebView2 connection timeout')) }, 3000)
        socket.addEventListener('open', () => { clearTimeout(timeout); resolve(socket) }, { once: true })
        socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('WebView2 connection failed')) }, { once: true })
      })
    }
    await pause(350)
  }
  throw new Error('The installed wallet did not navigate to its Tauri origin within 60 seconds')
}

const socket = await connect()
let commandId = 0
async function command(method, params) {
  const id = ++commandId
  return await new Promise((resolve, reject) => {
    function finish(callback, value) {
      clearTimeout(timeout)
      socket.removeEventListener('message', onMessage)
      callback(value)
    }
    function onMessage(event) {
      const message = JSON.parse(event.data)
      if (message.id !== id) return
      if (message.error) finish(reject, new Error(`Native WebView2 rejected ${method}`))
      else finish(resolve, message.result)
    }
    const timeout = setTimeout(() => finish(reject, new Error(`Native WebView2 timed out during ${method}`)), 3000)
    socket.addEventListener('message', onMessage)
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function locate(selector, label, hash) {
  const expression = `(() => {
    if (!['http://tauri.localhost', 'https://tauri.localhost'].includes(location.origin) ||
        (location.hash || '#/') !== ${JSON.stringify(hash)}) return null;
    const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
      .find(el => el.textContent.trim().toLowerCase() === ${JSON.stringify(label.toLowerCase())});
    if (!el || el.disabled || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') return null;
    el.scrollIntoView({ block: 'center' });
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    return rect.width > 0 && rect.height > 0 && el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
  })()`
  while (Date.now() < deadline) {
    const reply = await command('Runtime.evaluate', { expression, returnByValue: true })
    if (reply.result?.value) return reply.result.value
    await pause(300)
  }
  throw new Error(`The installed wallet did not render an actionable "${label}" at the expected route`)
}
async function click(point) {
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
}

try {
  await click(await locate('button', 'Restore wallet data file', '#/'))
  await click(await locate('a', 'Back to sign in', '#/recovery/wallet-data'))
  await locate('button', 'Restore wallet data file', '#/')
  const origin = 'http://127.0.0.1:7171'
  const headers = { 'Content-Type': 'application/json', Origin: origin, Originator: origin }
  const response = await fetch('http://127.0.0.1:3321/getVersion', {
    method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(5000)
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).version, 'wallet-brc100-1.0.0')
  // Trust this wallet's generated public certificate only for the test client. Windows consent stays pending.
  const ca = await readFile(path.join(process.env.LOCALAPPDATA, 'app.user.wallet', 'certificates', 'metanet-localhost.pem'))
  await new Promise((resolve, reject) => {
    const req = httpsRequest('https://127.0.0.1:2121/getVersion', {
      method: 'POST', headers, ca, signal: AbortSignal.timeout(5000)
    }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { data += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200)
          assert.equal(JSON.parse(data).version, 'wallet-brc100-1.0.0')
          resolve()
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end('{}')
  })
  console.log('Installed Peacock Wallet opened recovery, returned to sign in, and answered HTTP and verified HTTPS bridge calls.')
} finally {
  socket.close()
}
