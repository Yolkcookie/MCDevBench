import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import DebugApp from './DebugApp';
import GameViewportApp from './GameViewportApp';

const viewKind = document.body.dataset.view;
const RootApp =
  viewKind === 'game-debugger'
    ? DebugApp
    : viewKind === 'game-viewport'
      ? GameViewportApp
      : App;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootApp />
  </React.StrictMode>
);
