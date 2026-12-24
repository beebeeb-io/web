/**
 * Hidden username field for password-creation forms.
 *
 * iOS and every password manager pair a new password with an account only when the
 * form carries a username next to autocomplete="new-password". This is the standard
 * pattern (Apple / Chrome password-form guidance): a real text input, visually hidden
 * (not display:none, which managers ignore), out of the tab order and the a11y tree.
 */
export function UsernameField({ email }: { email: string }) {
  return (
    <input
      type="text"
      name="username"
      autoComplete="username"
      value={email}
      readOnly
      tabIndex={-1}
      aria-hidden="true"
      className="sr-only"
      data-testid="password-form-username"
    />
  )
}
