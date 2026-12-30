// What the activity setting says. True for what the server does today; when erasing of old activity goes on, only this file changes.

export const STATE_ON = 'On: sign-ins and file actions are recorded'
export const STATE_OFF = 'Off: sign-ins and file actions are not recorded'

export const TURNED_ON =
  'Keeps your sign-ins (shortened IP address and device, and the country when you approve a device) and what you do in your account (uploads, downloads, shares, deletes, security changes), never what is in the files. File names stay encrypted. You can turn this off at any time.'

export const TURN_OFF_TITLE = 'Turn off activity tracking?'
export const TURN_OFF_TEXT =
  'We stop recording your sign-ins and file actions now. Your list of sign-ins is deleted and your activity page becomes empty, also when you turn this on again later. Some older lines stay in our own log.'
export const TURN_OFF_WARNING = "This can't be undone."
export const TURN_OFF_BUTTON = 'Turn off and delete'
export const TURN_OFF_CONFIRM = 'Confirm that it is you, to turn off activity tracking.'
export const TURN_OFF_AGAIN = 'That took too long, so nothing changed. Confirm again that it is you.'

export const EXPLAINED =
  "When this is on, we record sign-ins and what was done with your files, not what is in them. We cannot read them. When it is off, we record neither, and we can't notice unusual downloads from your account. What your account needs to work is kept either way, such as your devices, the list of file changes that keeps them in step, your shares and your payments."

export const SIGN_INS_HINT = 'Your last 10 sign-ins, recorded only when activity tracking is on.'
export const SIGN_INS_OFF = "Activity tracking is off, so we don't record your sign-ins. You can turn it on in"
