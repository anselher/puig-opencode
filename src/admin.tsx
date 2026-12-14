import { createRoot } from 'react-dom/client';
import { AdminRoot } from './admin/AdminRoot.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(<AdminRoot />);
