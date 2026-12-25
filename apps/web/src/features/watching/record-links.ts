/**
 * Where a watched record opens, and what it is called. The subscriptions list
 * gives a subject and an id only, so each feature with record pages registers
 * its subject in `features/<feature>/record-link.ts` (default export), as it
 * registers its menu entry in `nav.ts`; removing the feature removes it. A
 * subject without one is listed by its name and id, still with a stop button.
 */
export type RecordLink = {
  subject: string;
  /**
   * What its records are called, an i18n key (`order-lines:title`): the heading
   * of their table on a parent's page. Left out: the subject's name in words.
   */
  label?: string;
  /** The record's page in the web app. */
  path: (id: string) => string;
  /**
   * The feature's list page, when it takes `?<reference>=<id>` (useListScope):
   * a parent's child table opens it narrowed to the parent ("Open all").
   */
  list?: string;
  /** Its name, read from the API (the list shows it in place of the id). */
  title: (id: string) => Promise<string>;
};

const LINKS = Object.values(
  import.meta.glob<RecordLink>('../*/record-link.ts', {
    eager: true,
    import: 'default',
  }),
);

export const recordLinkOf = (subject: string): RecordLink | undefined =>
  LINKS.find((link) => link.subject === subject);
