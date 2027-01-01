// The address got its account elsewhere while this sign-up was under way:
// the 12 words and the password made in this tab belong to no account.
import { OnboardingFrame } from './frame'

export function AddressTaken() {
  return (
    <OnboardingFrame
      screen="address_taken"
      title="This address already has an account"
      subtitle="Sign in with the password of that account. The 12 words and the password you just made here do not belong to it."
    >
      <a
        href="/login"
        data-testid="address-taken-sign-in"
        className="inline-flex w-full items-center justify-center rounded-lg bg-amber px-lg py-md text-base font-medium text-on-amber hover:brightness-95"
      >
        Sign in
      </a>
    </OnboardingFrame>
  )
}
