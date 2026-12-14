import { createHash } from 'node:crypto'
export const emailKey = (email) =>
  `email-verification:${createHash('sha256')
    .update(
      String(email ?? '')
        .trim()
        .toLowerCase(),
    )
    .digest('hex')}`
export function emailBlocked(store, email) {
  return store.workbenchGet(emailKey(email))?.conclusive?.status === 'invalid'
}
