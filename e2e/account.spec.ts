import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { NO_KEYRING } from '../src/main/secure-storage'
import type { AccountState } from '../src/shared/account'
import { waitFor } from './helpers/env'
import type { GuiSession } from './helpers/session'
import { expect, test } from './helpers/test'

const SESSION = 's'.repeat(72)

/** The account service as Gui sees it: sign-in attempts and an account. */
function accountService() {
  const service = {
    port: 0,
    loopback: 0,
    starts: 0,
    updates: false,
    signedOut: false,
    /** Every path Gui has asked for, in order */
    asked: [] as string[],
    /** Said instead of starting a sign-in */
    refusal: null as string | null,
  }
  const readBody = (request: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve) => {
      let body = ''
      request.on('data', (part) => {
        body += part
      })
      request.on('end', () => resolve(body ? JSON.parse(body) : {}))
    })
  const server = createServer((request, response) => {
    const reply = (body: unknown, status = 200) => {
      response.statusCode = status
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(body))
    }
    // A proxy is asked for the whole address, the service itself for the path alone.
    const { pathname } = new URL(request.url ?? '/', 'http://service')
    service.asked.push(pathname)
    void readBody(request).then((body) => {
      if (pathname === '/auth/start') {
        if (service.refusal) return reply({ error: service.refusal }, 503)
        service.starts++
        service.loopback = Number(body.port)
        return reply({ attempt: 'a'.repeat(72), id: 'public', expiresAt: Date.now() + 60_000 })
      }
      if (pathname === '/auth/token')
        return body.code === 'one-time'
          ? reply({ session: SESSION })
          : reply({ error: 'Sign-in did not finish. Try again.' }, 401)
      if (pathname === '/auth/cancel') return reply({ ok: true })
      if (pathname === '/account/updates') {
        service.updates = body.updates === true
        return reply({ ok: true })
      }
      if (pathname === '/logout') {
        service.signedOut = true
        return reply({ ok: true })
      }
      if (pathname === '/account')
        return reply({
          account: {
            email: 'designer@example.com',
            name: 'Designer',
            updates: service.updates,
          },
          profile: null,
        })
      reply({ error: 'Not found' }, 404)
    })
  })
  return {
    service,
    listen: () =>
      new Promise<string>((resolve) =>
        server.listen(0, '127.0.0.1', () => {
          const address = server.address()
          service.port = address && typeof address === 'object' ? address.port : 0
          resolve(`http://127.0.0.1:${service.port}`)
        }),
      ),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

/** No browser opens, and the Keychain isn't asked. */
const standIns = (session: GuiSession) =>
  session.app.evaluate(({ shell, safeStorage }) => {
    const opened: string[] = []
    ;(globalThis as unknown as { opened: string[] }).opened = opened
    shell.openExternal = async (target) => void opened.push(target)
    safeStorage.isEncryptionAvailable = () => true
    safeStorage.encryptString = (value) => Buffer.from(`test-encrypted:${value}`)
    safeStorage.decryptString = (value) => value.toString().replace(/^test-encrypted:/, '')
  })

/** Where the browser was sent, which is only once the service has answered. */
const opened = (session: GuiSession) =>
  session.app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)

/** Settings → Account, in its own window. */
async function accountSettings(session: GuiSession) {
  await session.chrome.evaluate(() => window.gui.openSettings('account'))
  return waitFor(
    () =>
      session.app
        .context()
        .pages()
        .find((page) => page.url().endsWith('/settings.html')),
    'the Settings window',
  )
}

test('a project opens without a Gui account, and Gui never asks for one', async ({ launch }) => {
  const fake = accountService()
  const url = await fake.listen()
  try {
    // GUI_OPEN asks for the project at launch, as the `gui` command or the Dock would.
    const session = await launch({ fixture: 'vite', env: { GUI_ACCOUNTS_URL: url } })
    await session.waitForPreview()
    expect(fake.service.asked).toEqual([])
    expect(existsSync(join(session.fixture.userData, 'github-session'))).toBe(false)
  } finally {
    await fake.close()
  }
})

test('Settings signs in and out; a sign-in that fails says so, and one cancelled doesn’t', async ({
  launch,
}) => {
  const fake = accountService()
  const url = await fake.listen()
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_ACCOUNTS_URL: url },
    })
    await standIns(session)
    // The start screen is there at once, signed out.
    const openProject = session.chrome.getByRole('button', { name: 'Open project…' })
    await expect(openProject).toBeVisible()

    const settings = await accountSettings(session)
    const signIn = settings.getByRole('button', { name: 'Sign in', exact: true })
    const waiting = settings.getByText('Finish signing in with your browser')
    const comeBack = (code: string) =>
      fetch(`http://127.0.0.1:${fake.service.loopback}/callback?code=${code}`)

    // Cancelling goes back without an error.
    await signIn.click()
    await expect.poll(() => opened(session)).toEqual([`${url}/signin/workos?a=public`])
    await settings.getByRole('button', { name: 'Cancel' }).click()
    await expect(signIn).toBeVisible()
    await expect(settings.getByRole('alert')).toHaveCount(0)

    // A code the service refuses ends the attempt with its message.
    await signIn.click()
    await expect(waiting).toBeVisible()
    await expect.poll(async () => (await opened(session)).length).toBe(2)
    expect(await (await comeBack('stale')).text()).toContain('Sign-in didn’t finish')
    await expect(settings.getByRole('alert')).toContainText('Sign-in did not finish')

    await signIn.click()
    await expect.poll(async () => (await opened(session)).length).toBe(3)
    expect(await (await comeBack('one-time')).text()).toContain('You’re signed in to Gui')
    await expect(settings.getByText('designer@example.com', { exact: true })).toBeVisible()
    expect(existsSync(join(session.fixture.userData, 'github-session'))).toBe(true)
    // The app leaves product updates to the account service.
    expect(fake.service.updates).toBe(false)

    // Signed out, Gui goes on as before.
    await settings.getByRole('button', { name: 'Sign out' }).click()
    await expect.poll(() => fake.service.signedOut).toBe(true)
    await expect(signIn).toBeVisible()
    await expect(openProject).toBeVisible()
  } finally {
    await fake.close()
  }
})

test('Settings says when a sign-in won’t be kept, with the help page as a link', async ({
  launch,
}) => {
  const fake = accountService()
  const url = await fake.listen()
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_ACCOUNTS_URL: url },
    })
    const settings = await accountSettings(session)
    await expect(settings.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
    const state: AccountState = { configured: true, signedIn: false, note: NO_KEYRING }
    await session.app.evaluate(({ BrowserWindow }, state) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send('account', state)
    }, state)
    await expect(settings.getByText('without a keyring')).toBeVisible()
    await expect(
      settings.getByRole('link', { name: 'usegui.com/docs#linux-keyring' }),
    ).toBeVisible()
    await settings.screenshot({ path: test.info().outputPath('no-keyring.png') })
  } finally {
    await fake.close()
  }
})

test('sign-in goes through the network’s proxy, and says so when the proxy is gone', async ({
  launch,
}) => {
  const proxy = accountService()
  const { host } = new URL(await proxy.listen())
  // Nothing listens at the service's own address any more: only the proxy can answer for it.
  const service = accountService()
  const url = await service.listen()
  await service.close()
  try {
    const session = await launch({
      fixture: 'vite',
      open: 'recent',
      env: { GUI_ACCOUNTS_URL: url },
      // As the system's settings would set it, but for this computer's own addresses too.
      args: [`--proxy-server=${host}`, '--proxy-bypass-list=<-loopback>'],
    })
    await standIns(session)
    const settings = await accountSettings(session)
    const signIn = settings.getByRole('button', { name: 'Sign in', exact: true })

    await signIn.click()
    await expect.poll(() => opened(session)).toEqual([`${url}/signin/workos?a=public`])
    await fetch(`http://127.0.0.1:${proxy.service.loopback}/callback?code=one-time`)
    await settings.getByRole('button', { name: 'Sign out' }).click()
    await expect.poll(() => proxy.service.signedOut).toBe(true)

    await proxy.close()
    await signIn.click()
    await expect(settings.getByRole('alert')).toHaveText(
      'Couldn’t reach Gui accounts through your proxy. Check your proxy settings, then try again.',
    )
  } finally {
    await proxy.close()
  }
})
