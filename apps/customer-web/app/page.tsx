import { preload } from 'react-dom';
import { HomeGate } from '../components/member-home';
import { HOME_API_PATH } from '../lib/portal/home-path';

export default function Home() {
  // The shell renders from JS, so the data request starts here, in parallel with the bundle.
  preload(HOME_API_PATH, { as: 'fetch', crossOrigin: 'anonymous' });
  preload('/api/portal/me', { as: 'fetch', crossOrigin: 'anonymous' });
  return <HomeGate />;
}
