import {
  Field,
  FieldDescription,
  FieldLabel,
} from '@nestjs-monorepo/ui/components/field';
import { Switch } from '@nestjs-monorepo/ui/components/switch';
import { withForm } from '@/lib/form';
import { connectionValues } from './connection-form';

/** An on/off field of the connection dialog, with what it does. */
export const SwitchField = withForm({
  defaultValues: connectionValues(),
  props: {} as {
    name: 'enabled' | 'jitProvisioning' | 'allowIdpInitiated';
    label: string;
    description: string;
  },
  render: function Render({ form, name, label, description }) {
    return (
      <form.Field name={name}>
        {(f) => (
          <Field orientation="horizontal">
            <Switch
              id={`field-${name}`}
              checked={f.state.value}
              onCheckedChange={f.handleChange}
            />
            <div className="flex flex-col gap-1">
              <FieldLabel htmlFor={`field-${name}`}>{label}</FieldLabel>
              <FieldDescription>{description}</FieldDescription>
            </div>
          </Field>
        )}
      </form.Field>
    );
  },
});
