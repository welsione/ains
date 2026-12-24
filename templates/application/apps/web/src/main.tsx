import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../../../vendor/ains/foundation/runtime/web/styles.css';
import App from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
