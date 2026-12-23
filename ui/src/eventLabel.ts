/** Routines made in the app are stored under generated names, which mean nothing to a reader. */
export function isAppRoutine(name: string): boolean {
  return /^routine-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name);
}
