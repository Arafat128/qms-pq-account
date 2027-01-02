/** Extra restore-screen text after a failed import. The "may already have been added" hint is only for TIMEOUT. */
export function restoreFailureFollowup(code: string | undefined, locked: boolean): string {
  if (locked) return " The wallet is locked. Unlock it and try again.";
  if (code === "TIMEOUT") return " Check the account list: the backup may already have been added.";
  return "";
}
