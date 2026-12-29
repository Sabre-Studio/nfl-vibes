export type SignInIdentifier =
  | { kind: 'email'; email: string }
  | { kind: 'username'; username: string }

export function sanitizeRedirectPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/'
  const trimmed = raw.trim()
  if (!trimmed) return '/'
  if (!trimmed.startsWith('/')) return '/'
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return '/'
  // Disallow control characters that could confuse parsers or header handling.
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return '/'
  }
  if (trimmed === '/login' || trimmed.startsWith('/login?') || trimmed.startsWith('/login/')) {
    return '/'
  }
  return trimmed
}

export function classifySignInIdentifier(raw: string): SignInIdentifier | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.includes('@')) {
    return { kind: 'email', email: trimmed }
  }
  return { kind: 'username', username: trimmed }
}

export function buildLoginRedirectTarget(location: {
  pathname: string
  searchStr?: string
}): string | undefined {
  const candidate = sanitizeRedirectPath(`${location.pathname}${location.searchStr ?? ''}`)
  return candidate === '/' ? undefined : candidate
}
