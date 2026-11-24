import { viewerDocument, viewerWindow, viewerRoot } from './environment.ts';
import { createApp } from 'vue';
import App from './App.vue';
import './style.css';
import './mobile.css';
import './mobile-fonts.css';
import 'katex/dist/katex.min.css';

export function mountViewer(element: Element) {
  const app = createApp(App);
  app.mount(element);
  return () => app.unmount();
}

export const unmount = mountViewer(viewerDocument().querySelector('#app')!);
if (import.meta.hot) import.meta.hot.dispose(unmount);
