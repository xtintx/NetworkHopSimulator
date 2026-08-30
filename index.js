import React from "react";
import { createRoot } from "react-dom/client";
import BleChainVisualizer from "./my/my.jsx";

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error('Missing <div id="root"></div> element.');
}

createRoot(rootElement).render(
  <React.StrictMode>
    <BleChainVisualizer />
  </React.StrictMode>
);