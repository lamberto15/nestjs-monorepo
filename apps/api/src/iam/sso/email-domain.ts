/** The domain part of an address, lower case; undefined for anything that isn't one. */
export function emailDomain(email: string | undefined | null) {
  const at = email?.lastIndexOf('@') ?? -1;
  return at > 0 ? email!.slice(at + 1).toLowerCase() : undefined;
}
