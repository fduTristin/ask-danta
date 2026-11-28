import ReactDOM from 'react-dom/client';
import { App } from './App';
import './style.css';
import './schedule.css';

if (window.desktop) document.documentElement.classList.add('desktop-window');

ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
