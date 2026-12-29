import { buttonVariants } from '@nestjs-monorepo/ui/components/button';
import { expect, it } from 'vitest';

// A link drawn as a button takes these classes without `cn`: two borders in
// them, and the stylesheet's order decides, which left it none in light mode.
it('gives an outline button one border colour', () => {
  const classes = buttonVariants({ variant: 'outline' }).split(' ');
  expect(classes).toContain('border-border');
  expect(classes).not.toContain('border-transparent');
});
