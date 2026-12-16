import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../fonts";
import "../styles.css";
import { OnboardingApp } from "./OnboardingApp";

createRoot(document.getElementById("root")!).render(<StrictMode><OnboardingApp /></StrictMode>);
