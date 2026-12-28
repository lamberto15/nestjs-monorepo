import { KeyRoundIcon } from 'lucide-react';
import type { NavContribution } from '@/nav';

export default {
  group: 'configuration',
  order: 80,
  to: '/provider-keys',
  label: 'provider-credentials:nav',
  icon: KeyRoundIcon,
  permission: 'ProviderCredential.read',
} satisfies NavContribution;
