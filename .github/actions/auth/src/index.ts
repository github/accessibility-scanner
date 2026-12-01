import type {AuthContextOutput} from './types.d.js'
import process from 'node:process'
import * as core from '@actions/core'
import playwright from 'playwright'

export default async function () {
  core.info("Starting 'auth' action")

  let browser: playwright.Browser | undefined
  let context: playwright.BrowserContext | undefined
  let page: playwright.Page | undefined
  try {
    // Get inputs
    const loginUrl = core.getInput('login_url', {required: true})
    const username = core.getInput('username', {required: true})
    const password = core.getInput('password', {required: true})
    core.setSecret(password)
    const ignoreHttpsErrors = core.getInput('ignore_https_errors', {required: false}).toLowerCase() === 'true'

    // Launch a headless browser
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath: process.env.CI ? '/usr/bin/google-chrome' : undefined,
    })
    context = await browser.newContext({
      // Try HTTP Basic authentication
      httpCredentials: {
        username,
        password,
      },
      ...(ignoreHttpsErrors ? {ignoreHTTPSErrors: true} : {}),
    })
    page = await context.newPage()

    // Navigate to login page
    core.info('Navigating to login page')
    await page.goto(loginUrl)

    // Check for a login form.
    // If no login form is found, then either HTTP Basic auth succeeded, or the page does not require authentication.
    core.info('Checking for login form')
    const [usernameField, passwordField] = await Promise.all([
      page.getByLabel(/user ?name/i).first(),
      page.getByLabel(/password/i).first(),
    ])
    const [usernameFieldExists, passwordFieldExists] = await Promise.all([usernameField.count(), passwordField.count()])
    if (usernameFieldExists && passwordFieldExists) {
      // Try form authentication
      core.info('Filling username')
      await usernameField.fill(username)
      core.info('Filling password')
      await passwordField.fill(password)
      core.info('Logging in')
      await page
        .getByLabel(/password/i)
        .locator('xpath=ancestor::form')
        .evaluate(form => (form as HTMLFormElement).submit())
    } else {
      core.info('No login form detected')
      // This occurs if HTTP Basic auth succeeded, or if the page does not require authentication.
    }

    // Output authenticated session state
    const {cookies, origins} = await context.storageState()
    const authContextOutput: AuthContextOutput = {
      username,
      password,
      cookies: cookies.map(cookie => {
        if (cookie.value.length > 0) core.setSecret(cookie.value)
        return cookie
      }),
      localStorage: origins.reduce(
        (acc, {origin, localStorage}) => {
          acc[origin] = localStorage.reduce(
            (acc, {name, value}) => {
              if (value.length > 0) core.setSecret(value)
              acc[name] = value
              return acc
            },
            {} as Record<string, string>,
          )
          return acc
        },
        {} as Record<string, Record<string, string>>,
      ),
    }
    const serializedAuthContext = JSON.stringify(authContextOutput)
    core.setSecret(serializedAuthContext)
    core.setOutput('auth_context', serializedAuthContext)
    core.debug("Output: 'auth_context'")
  } catch (error) {
    if (page) {
      core.info(`Errored at page URL: ${page.url()}`)
    }
    core.setFailed(`${error}`)
    process.exit(1)
  } finally {
    // Clean up
    await context?.close()
    await browser?.close()
  }

  core.info("Finished 'auth' action")
}
