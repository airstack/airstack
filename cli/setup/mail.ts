// Step `mail`: host.mail: off turns off the local mail server and blocks port 25.

import { resolveScript, executeSetupScript } from '../lib/remote-script.js'
import { fail, getDistro, type SetupContext } from './context.js'

export async function cmdMail(ctx: SetupContext) {
  const { config, projectRoot, sharedPaths, ssh } = ctx
  if (config.host.mail !== 'off') fail('nothing to do: host.mail is not off in the machine file')
  const scriptPath = resolveScript(projectRoot, sharedPaths, await getDistro(ctx), 'mail')

  console.log(`\n\x1b[1mMail off\x1b[0m`)
  console.log(`  Target: ${ssh.user}@${ssh.host}:${ssh.port}\n`)

  const result = await executeSetupScript({ ssh, scriptPath })
  if (result.exitCode !== 0 || !result.stdout.includes('SETUP_MAIL_OK')) {
    fail('mail script failed (see its output above)')
  }
}
