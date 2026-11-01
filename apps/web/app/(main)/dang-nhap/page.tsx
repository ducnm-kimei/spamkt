import { Suspense } from 'react';
import { LoginFlow } from '../../../components/auth/login-flow';

// useSearchParams (the `next` target) needs a Suspense boundary for static prerendering.
export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginFlow />
    </Suspense>
  );
}
