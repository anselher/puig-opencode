import { createRoot } from 'react-dom/client';
import { PlayerApp } from './player/PlayerApp.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(<PlayerApp />);
