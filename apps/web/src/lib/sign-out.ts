import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { isApiError } from '@nestjs-monorepo/api-client';
import {
  rememberedDevice,
  unsubscribe,
} from '@/features/notifications/web-push';
import { api } from '@/lib/api';
import { createSession } from '@/lib/session';

/**
 * Signs out (this session, or every one) and goes to sign-in. A 401 means
 * the session was over already: signed out all the same. Any other failure
 * (the API unreachable, a 5xx) leaves the user signed in, and the global
 * handler says why.
 */
export function useSignOut(everywhere = false) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const signedOut = async () => {
    createSession(queryClient).clear();
    // Signed out already: a form's unsaved-changes guard has nothing to keep.
    await router.navigate({ to: '/sign-in', ignoreBlocker: true });
  };
  return useMutation({
    mutationFn: async () => {
      // While the session still allows removing the device row; a failure
      // must not keep the user signed in.
      if (rememberedDevice()) {
        await unsubscribe().catch(() => {});
      }
      try {
        await api.POST(
          everywhere ? '/v1/auth/sign-out-everywhere' : '/v1/auth/sign-out',
        );
      } catch (error) {
        if (isApiError(error) && error.status === 401) {
          return;
        }
        throw error;
      }
    },
    onSuccess: signedOut,
  });
}
