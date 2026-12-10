import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { applyTheme, loadTheme } from './theme';
import { ErrorBoundary } from './components/ErrorBoundary';

// 应用本地主题（亮/暗 + 主题色）：必须在首次 render 之前，
// 否则会先按默认（跟随宿主 = 深色）渲染一帧、再切成用户选的主题——出现明显闪烁。
applyTheme(loadTheme());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
