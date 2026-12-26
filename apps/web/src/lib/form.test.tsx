import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useAppForm } from '@/lib/form';
import { z } from '@/lib/zod';

// Each field helper with a hint, and with the hint and its error: the
// control's accessible description (aria-describedby) is what a screen
// reader announces after its name.

const required = z.string().min(1, 'Required');
const options = [{ value: 'en', label: 'English' }];

function Choice(props: { options: { value: string; label: string }[] }) {
  const form = useAppForm({ defaultValues: { value: '' } });
  return (
    <form.AppField
      name="value"
      children={(f) => (
        <f.SelectField
          label="Calendar"
          placeholder={props.options === options ? 'Choose' : undefined}
          options={props.options}
        />
      )}
    />
  );
}

describe('a select with nothing chosen', () => {
  it('shows the option for nothing when it has one, else the placeholder', () => {
    const view = render(
      <Choice options={[{ value: '', label: 'None' }, ...options]} />,
    );
    expect(
      screen.getByRole('combobox', { name: 'Calendar' }),
    ).toHaveTextContent('None');
    view.unmount();
    render(<Choice options={options} />);
    expect(
      screen.getByRole('combobox', { name: 'Calendar' }),
    ).toHaveTextContent('Choose');
  });
});

function Form(props: {
  field: 'text' | 'textarea' | 'code' | 'select' | 'date';
}) {
  const form = useAppForm({
    defaultValues: { value: '' },
    onSubmit: () => undefined,
  });
  const common = { name: 'value' as const, validators: { onChange: required } };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
      }}
    >
      {props.field === 'text' && (
        <form.AppField
          {...common}
          children={(f) => <f.TextField label="Name" description="Hint" />}
        />
      )}
      {props.field === 'textarea' && (
        <form.AppField
          {...common}
          children={(f) => <f.TextAreaField label="Name" description="Hint" />}
        />
      )}
      {props.field === 'code' && (
        <form.AppField
          {...common}
          children={(f) => <f.CodeField label="Name" description="Hint" />}
        />
      )}
      {props.field === 'select' && (
        <form.AppField
          {...common}
          children={(f) => (
            <f.SelectField label="Name" description="Hint" options={options} />
          )}
        />
      )}
      {props.field === 'date' && (
        <form.AppField
          {...common}
          children={(f) => <f.DateField label="Name" description="Hint" />}
        />
      )}
      <button type="submit">Send</button>
    </form>
  );
}

const cases = [
  ['TextField', 'text', () => screen.getByRole('textbox', { name: 'Name' })],
  [
    'TextAreaField',
    'textarea',
    () => screen.getByRole('textbox', { name: 'Name' }),
  ],
  ['CodeField', 'code', () => screen.getByLabelText('Name')],
  [
    'SelectField',
    'select',
    () => screen.getByRole('combobox', { name: 'Name' }),
  ],
  ['DateField', 'date', () => screen.getByRole('textbox', { name: 'Name' })],
] as const;

describe('DateField', () => {
  it('takes a day typed in, or picked on its calendar, as 2026-01-31', async () => {
    const user = userEvent.setup();
    render(<Form field="date" />);
    const input = screen.getByRole('textbox', { name: 'Name' });
    await user.type(input, '2026-01-31');
    expect(input).toHaveValue('2026-01-31');
    // The calendar opens on the typed day's month; another day replaces it.
    // Its label: `form.pickDate` here, with no catalog loaded.
    await user.click(screen.getByRole('button', { name: /pick/i }));
    await user.click(await screen.findByRole('button', { name: /January 15/ }));
    await waitFor(() => expect(input).toHaveValue('2026-01-15'));
  });
});

describe.each(cases)('%s', (_name, field, control) => {
  it('is described by its hint', () => {
    render(<Form field={field} />);
    expect(control()).toHaveAccessibleDescription('Hint');
  });

  it('is described by its hint and its error', async () => {
    render(<Form field={field} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Required');
    expect(control()).toHaveAccessibleDescription('Hint Required');
  });
});

describe.each(cases)(
  '%s, with the same field twice on the page',
  (_name, field) => {
    // Two forms with a field of one name (/onboarding: the email and the
    // password sections both ask for `currentPassword`): each label names its
    // own control, not the first one of that name.
    it('labels each control by its own form', () => {
      render(
        <>
          <Form field={field} />
          <Form field={field} />
        </>,
      );
      const controls = screen.getAllByLabelText('Name');
      expect(controls).toHaveLength(2);
      expect(controls[0]).not.toBe(controls[1]);
      expect(controls[0]!.id).not.toBe(controls[1]!.id);
    });
  },
);

describe.each(cases)('%s, after a failed submit', (_name, field, control) => {
  it('has the focus, so the error is where the user is', async () => {
    render(<Form field={field} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    await waitFor(() => expect(control()).toHaveFocus());
  });
});

describe('a field without a hint', () => {
  it('is described by its error alone, and by nothing before it', async () => {
    function Bare() {
      const form = useAppForm({
        defaultValues: { value: '' },
        onSubmit: () => undefined,
      });
      return (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void form.handleSubmit();
          }}
        >
          <form.AppField
            name="value"
            validators={{ onChange: required }}
            children={(f) => <f.TextField label="Name" />}
          />
          <button type="submit">Send</button>
        </form>
      );
    }
    render(<Bare />);
    const input = screen.getByRole('textbox', { name: 'Name' });
    expect(input).not.toHaveAttribute('aria-describedby');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    expect(input).toHaveAccessibleDescription('Required');
  });
});
