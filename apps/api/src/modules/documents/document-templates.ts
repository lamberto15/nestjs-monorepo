import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { FileTemplateEngine } from '@nestjs/mail';
import { BrandingService } from '../branding/branding.service.js';

/** The module's own templates (`pdf-layout`, `pdf-record`), copied to dist by nest-cli.json. */
export const DOCUMENT_TEMPLATES_DIR = join(import.meta.dirname, 'templates');

/**
 * Languages written right to left. Custom: `Intl.Locale#getTextInfo()`
 * answers the same, but not in every runtime the template may run on (and
 * TypeScript's lib doesn't type it yet); the list is short and stable.
 */
const RTL_LANGUAGES = new Set([
  'ar',
  'arc',
  'ckb',
  'dv',
  'fa',
  'he',
  'ks',
  'ps',
  'sd',
  'ug',
  'ur',
  'yi',
]);

/** `rtl` for a language written right to left (`ar`, `ar-AE`), else `ltr`. */
export const textDirection = (locale: string): 'rtl' | 'ltr' =>
  RTL_LANGUAGES.has(locale.split(/[-_]/)[0]!.toLowerCase()) ? 'rtl' : 'ltr';

/** Not cached: hash() is of the files as they are now, and so is the page. */
const engine = (dir: string) => new FileTemplateEngine({ dir, cache: false });

/**
 * Renders a document's HTML from its template, wrapped in `pdf-layout`
 * (the page, the fonts, `lang` and `dir`). A record's template lives in
 * the folder its `forRecord()` names (default: this module's own).
 *
 * The engine is @nestjs/mail's FileTemplateEngine, already the mails'
 * engine, used as it is rather than a template library added for this:
 * Handlebars' syntax, every `{{ value }}` HTML-escaped, a `{{ }}` anywhere
 * else in a tag (an unquoted attribute, between attributes) a compile
 * error, a template per language when one exists (`note.ar.html`), and no
 * helpers, so templates can't run code. `{{{ raw }}}` exists for the
 * layout's body only: document-templates.spec.ts refuses it anywhere else.
 *
 * Nothing remote: the layout's Content-Security-Policy allows inline
 * styles and `data:` images and fonts only, and Gotenberg's Chromium is
 * allowed to load the page itself and nothing else, on a network without
 * egress.
 */
@Injectable()
export class DocumentTemplates {
  constructor(private readonly branding: BrandingService) {}

  /**
   * A hash of what a page of `template` is made with besides its record: the
   * tenant's brand and the files of the layout's and the template's folders
   * (partials and other languages too). Equal ones make the same page.
   */
  async hash(template: { dir: string }, brand?: string): Promise<string> {
    const hash = createHash('sha256');
    hash.update(brand ?? (await this.branding.documentBrandHash()));
    for (const dir of new Set([DOCUMENT_TEMPLATES_DIR, template.dir])) {
      const files = (await readdir(dir, { recursive: true }))
        .filter((file) => file.endsWith('.html'))
        .sort();
      for (const file of files) {
        hash.update(file).update(await readFile(join(dir, file)));
      }
    }
    return hash.digest('hex');
  }

  /** The page's HTML, and the hash() of what it was made with. */
  async render(
    template: { name: string; dir: string },
    context: Record<string, unknown>,
    { locale, title }: { locale: string; title: string },
  ): Promise<{ html: string; hash: string }> {
    // The tenant's name, colour and logo (a data: URL): modules/branding.
    const { brand, hash } = await this.branding.forDocument();
    const page = {
      ...context,
      brand,
      lang: locale,
      dir: textDirection(locale),
      title,
    };
    const { html: body } = await engine(template.dir).render(
      template.name,
      page,
      { locale },
    );
    const { html } = await engine(DOCUMENT_TEMPLATES_DIR).render(
      'pdf-layout',
      { ...page, body },
      { locale },
    );
    return { html, hash: await this.hash(template, hash) };
  }
}
