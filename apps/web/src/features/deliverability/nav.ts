import { MailXIcon } from 'lucide-react';
import type { NavContribution } from '@/nav';

export default {
  group: 'platform',
  order: 30,
  to: '/mail-suppressions',
  label: 'deliverability:nav',
  icon: MailXIcon,
  permission: 'MailSuppression.read',
  operatorTenant: true,
} satisfies NavContribution;
