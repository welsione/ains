import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'amis/lib/themes/cxd.css';
import 'amis/lib/helper.css';
import './extensions/amis/register';
import App from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
