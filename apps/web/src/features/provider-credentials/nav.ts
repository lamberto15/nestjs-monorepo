import { PlugIcon } from 'lucide-react';
import type { NavContribution } from '@/nav';

export default {
  group: 'configuration',
  order: 15,
  to: '/integrations',
  label: 'provider-credentials:nav',
  icon: PlugIcon,
  permission: 'ProviderCredential.read',
} satisfies NavContribution;
