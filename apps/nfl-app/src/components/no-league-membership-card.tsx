import { Link } from '@tanstack/react-router'
import { ShieldAlert } from 'lucide-react'

export function NoLeagueMembershipCard({
  displayName,
  isAdmin,
}: {
  displayName: string
  isAdmin: boolean
}) {
  return (
    <main className="mx-auto max-w-xl px-6 py-16">
      <div className="border-border bg-card border p-6">
        <div className="mb-3 flex items-center gap-2 text-amber-700 dark:text-amber-400">
          <ShieldAlert className="size-5 shrink-0" aria-hidden="true" />
          <h1 className="text-lg font-bold">No League membership</h1>
        </div>
        <p className="text-muted-foreground text-sm">
          You are signed in as <span className="text-foreground font-medium">{displayName}</span>,
          but you are not a Player in this League yet. Ask a League Owner for an Invite Link to
          join.
        </p>
        {isAdmin && (
          <div className="mt-4">
            <Link
              to="/admin"
              className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring inline-flex h-9 items-center rounded-(--ui-radius) px-3.5 text-xs font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Go to Administrator desk
            </Link>
          </div>
        )}
      </div>
    </main>
  )
}
