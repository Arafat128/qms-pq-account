import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../fonts";
import "../styles.css";
import { PopupApp } from "./PopupApp";

createRoot(document.getElementById("root")!).render(<StrictMode><PopupApp /></StrictMode>);
