import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { expect, it, vi } from 'vitest';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@nestjs-monorepo/ui/components/dropdown-menu';
import { BuildInfo } from '@/components/build-info';
import { renderComponent } from '@/test/render-component';
import { server } from '@/test/server';

const OLD = { sha: 'a'.repeat(40), version: '1.0.0' };
const NEW = { sha: 'b'.repeat(40), version: '1.1.0' };

// The build this tab runs (empty under Vitest otherwise).
vi.mock('@/lib/build-version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/build-version')>()),
  loadedBuild: { sha: 'a'.repeat(40), version: '1.0.0' },
}));

async function renderMenu() {
  await renderComponent(
    <DropdownMenu>
      <DropdownMenuTrigger>Ada</DropdownMenuTrigger>
      <DropdownMenuContent>
        <BuildInfo />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  const user = userEvent.setup();
  const open = () => user.click(screen.getByRole('button', { name: 'Ada' }));
  return { user, open };
}

it('shows the deployed versions as the menu opens, and asks again at each opening', async () => {
  let deployed = OLD;
  const answer = () => HttpResponse.json(deployed);
  server.use(
    http.get('/version.json', answer),
    http.get('/health/version', answer),
  );
  const { user, open } = await renderMenu();

  await open();
  expect(
    await screen.findByText('Deployed web: 1.0.0 (aaaaaaaaaaaa)'),
  ).toBeVisible();
  expect(screen.getByText('API: 1.0.0 (aaaaaaaaaaaa)')).toBeVisible();
  expect(screen.getByText('Up to date with deployed web')).toBeVisible();

  // Deployed while the menu stays open: its item asks again.
  deployed = NEW;
  await user.click(screen.getByRole('menuitem', { name: 'Check version' }));
  expect(await screen.findByText('Update available')).toBeVisible();
  expect(screen.getByRole('menuitem', { name: 'Reload' })).toBeVisible();

  // And back, seen by opening the menu alone.
  deployed = OLD;
  await user.keyboard('{Escape}');
  await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  await open();
  expect(await screen.findByText('Up to date with deployed web')).toBeVisible();
});

it('says the version is unknown when nothing answers', async () => {
  server.use(
    http.get('/version.json', () => HttpResponse.error()),
    http.get('/health/version', () => HttpResponse.error()),
  );
  const { open } = await renderMenu();
  await open();
  expect(await screen.findByText('Version unknown')).toBeVisible();
  expect(screen.getByText('API: Unknown')).toBeVisible();
});
