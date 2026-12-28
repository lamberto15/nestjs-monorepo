import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@nestjs-monorepo/ui/components/dialog';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { errorMessage } from '@/lib/errors';
import { FormAlert, useAppForm } from '@/lib/form';
import { unitOptions, unitRefsQuery } from '@/lib/list-refs';
import { useSetDefault, type Credential } from './queries';

/** Has one organizational unit use a credential instead of the tenant's default. */
export function UnitDialog(props: {
  credential: Credential;
  taken: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation('provider-credentials');
  const { id, kind, name } = props.credential;
  const setDefault = useSetDefault();
  const units = useQuery(unitRefsQuery);
  const options = unitOptions(units.data ?? []).filter(
    (option) => !props.taken.includes(option.value),
  );
  const form = useAppForm({
    defaultValues: { unitId: '' },
    onSubmit: async ({ value: { unitId } }) => {
      // A refusal is the global handler's to tell; the dialog stays open.
      await setDefault.mutateAsync({ kind, credentialId: id, unitId });
      toast.success(t('units.added', { name }));
      props.onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('units.addOf', { name })}</DialogTitle>
          <DialogDescription>{t('units.help')}</DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            form.handleSubmit().catch(() => undefined);
          }}
        >
          <FormAlert
            message={units.isError ? errorMessage(units.error) : undefined}
          />
          <form.AppField
            name="unitId"
            validators={{
              onSubmit: ({ value }) =>
                value ? undefined : { message: t('units.pick') },
            }}
          >
            {(f) => (
              <f.SelectField
                label={t('units.unit')}
                placeholder={t('units.pick')}
                options={options}
              />
            )}
          </form.AppField>
          <DialogFooter>
            <form.AppForm>
              <form.SubmitButton>{t('form.save')}</form.SubmitButton>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
