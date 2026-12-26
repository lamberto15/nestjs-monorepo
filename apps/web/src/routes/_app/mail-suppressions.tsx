import { createFileRoute } from '@tanstack/react-router';
import { requireMailOperator } from '@/features/deliverability/gate';
import { SuppressionsPage } from '@/features/deliverability/suppressions-page';

export const Route = createFileRoute('/_app/mail-suppressions')({
  beforeLoad: requireMailOperator,
  component: SuppressionsPage,
});
