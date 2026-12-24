/** Styles for the register. After changing classes, run: npm run build:css */
module.exports = {
    content: ['./hybrid_cloud_pos_system/index.html', './hybrid_cloud_pos_system/*.js'],
    plugins: [require('@tailwindcss/forms'), require('@tailwindcss/container-queries')],
    darkMode: "class",
    theme: {
        extend: {
            colors: {
                "primary": "#1F6F5C",
                "primary-hover": "#185A4A",
                "primary-fixed-dim": "#185A4A",
                "primary-container": "#EEF5F2",
                "on-primary": "#ffffff",
                "on-primary-container": "#0F362D",
                "secondary": "#36566F",
                "secondary-container": "#EFF3F6",
                "on-secondary": "#ffffff",
                "on-secondary-container": "#182734",
                "background": "#F7F6F3",
                "on-background": "#1C1B19",
                "surface": "#ffffff",
                "surface-bright": "#ffffff",
                "surface-dim": "#F7F6F3",
                "surface-container": "#EFEEEA",
                "surface-container-low": "#F7F6F3",
                "surface-container-lowest": "#ffffff",
                "surface-container-high": "#E3E1DB",
                "surface-container-highest": "#CFCCC4",
                "on-surface": "#1C1B19",
                "on-surface-variant": "#5B5852",
                "outline": "#9A968D",
                "outline-variant": "#E3E1DB",
                "error": "#B3261E",
                "error-container": "#FBEDEC",
                "on-error": "#ffffff",
                "on-error-container": "#5F120E",
                // Hard-coded Tailwind palette classes in the markup resolve to the house scales.
                "slate": { 50: "#F7F6F3", 100: "#EFEEEA", 200: "#E3E1DB", 300: "#CFCCC4", 400: "#9A968D", 500: "#77736A", 600: "#5B5852", 700: "#45423D", 800: "#2E2C29", 900: "#1C1B19", 950: "#121110" },
                "gray": { 50: "#F7F6F3", 100: "#EFEEEA", 200: "#E3E1DB", 300: "#CFCCC4", 400: "#9A968D", 500: "#77736A", 600: "#5B5852", 700: "#45423D", 800: "#2E2C29", 900: "#1C1B19", 950: "#121110" },
                "emerald": { 50: "#EEF5F2", 100: "#D7E8E1", 200: "#B0D1C4", 300: "#82B4A2", 400: "#4F907A", 500: "#2F7864", 600: "#1F6F5C", 700: "#185A4A", 800: "#13463A", 900: "#0F362D", 950: "#08201A" },
                "teal": { 50: "#EEF5F2", 100: "#D7E8E1", 200: "#B0D1C4", 300: "#82B4A2", 400: "#4F907A", 500: "#2F7864", 600: "#1F6F5C", 700: "#185A4A", 800: "#13463A", 900: "#0F362D", 950: "#08201A" },
                "purple": { 50: "#EFF3F6", 100: "#DBE4EB", 200: "#B8C9D6", 300: "#8EA8BC", 400: "#6585A0", 500: "#476A86", 600: "#36566F", 700: "#2B455A", 800: "#213546", 900: "#182734", 950: "#0E1820" },
                "indigo": { 50: "#EFF3F6", 100: "#DBE4EB", 200: "#B8C9D6", 300: "#8EA8BC", 400: "#6585A0", 500: "#476A86", 600: "#36566F", 700: "#2B455A", 800: "#213546", 900: "#182734", 950: "#0E1820" },
                "violet": { 50: "#EFF3F6", 100: "#DBE4EB", 200: "#B8C9D6", 300: "#8EA8BC", 400: "#6585A0", 500: "#476A86", 600: "#36566F", 700: "#2B455A", 800: "#213546", 900: "#182734", 950: "#0E1820" },
                "sky": { 50: "#EFF3F6", 100: "#DBE4EB", 200: "#B8C9D6", 300: "#8EA8BC", 400: "#6585A0", 500: "#476A86", 600: "#36566F", 700: "#2B455A", 800: "#213546", 900: "#182734", 950: "#0E1820" }
            },
            borderRadius: {
                "DEFAULT": "0.25rem",
                "md": "0.3125rem",
                "lg": "0.375rem",
                "xl": "0.375rem",
                "2xl": "0.5rem",
                "3xl": "0.5rem",
                "full": "9999px"
            },
            boxShadow: {
                "card": "none",
                "card-hover": "none",
                "glow-primary": "none",
                "inner-subtle": "none",
                "xs": "none",
                "sm": "none",
                "DEFAULT": "none",
                "md": "0 1px 2px rgba(28, 27, 25, 0.06)",
                "lg": "0 1px 2px rgba(28, 27, 25, 0.06)",
                "xl": "0 24px 60px -24px rgba(28, 27, 25, 0.30)",
                "2xl": "0 24px 60px -24px rgba(28, 27, 25, 0.30)"
            },
            // These names are used throughout the markup but were never defined, so spacing and sizes silently fell back to nothing.
            spacing: {
                "gutter": "1rem",
                "container-padding": "1.5rem",
                "margin-tablet": "1.25rem",
                "touch-target-min": "2.75rem",
                "action-target-lg": "3rem"
            },
            fontSize: {
                "display-lg": ["2.25rem", { lineHeight: "2.5rem", fontWeight: "600" }],
                "headline-lg": ["1.5rem", { lineHeight: "2rem", fontWeight: "600" }],
                "headline-md": ["1.125rem", { lineHeight: "1.5rem", fontWeight: "600" }],
                "label-xl": ["0.9375rem", { lineHeight: "1.375rem", fontWeight: "500" }],
                "label-md": ["0.8125rem", { lineHeight: "1.125rem", fontWeight: "500" }],
                "body-md": ["0.9375rem", { lineHeight: "1.5rem" }]
            },
            fontFamily: {
                "sans": ["'IBM Plex Sans'", "system-ui", "sans-serif"],
                "headline": ["'IBM Plex Sans'", "system-ui", "sans-serif"],
                "mono": ["'IBM Plex Mono'", "ui-monospace", "monospace"],
                "mono-price": ["'IBM Plex Mono'", "ui-monospace", "monospace"],
                "body-md": ["'IBM Plex Sans'", "system-ui", "sans-serif"],
                "headline-lg": ["'IBM Plex Sans'", "system-ui", "sans-serif"],
                "headline-md": ["'IBM Plex Sans'", "system-ui", "sans-serif"],
                "label-xl": ["'IBM Plex Sans'", "system-ui", "sans-serif"],
                "label-md": ["'IBM Plex Sans'", "system-ui", "sans-serif"]
            }
        }
    }
};
