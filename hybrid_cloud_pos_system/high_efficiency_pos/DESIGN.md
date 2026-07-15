---
name: High-Efficiency POS
colors:
  surface: '#fbf8ff'
  surface-dim: '#d9d9e7'
  surface-bright: '#fbf8ff'
  surface-container-lowest: '#ffffff'
  surface-container-low: '#f3f2ff'
  surface-container: '#ededfb'
  surface-container-high: '#e7e7f5'
  surface-container-highest: '#e1e1ef'
  on-surface: '#191b25'
  on-surface-variant: '#434656'
  inverse-surface: '#2e303a'
  inverse-on-surface: '#f0effe'
  outline: '#737688'
  outline-variant: '#c3c5d9'
  surface-tint: '#004ced'
  primary: '#003ec7'
  on-primary: '#ffffff'
  primary-container: '#0052ff'
  on-primary-container: '#dfe3ff'
  inverse-primary: '#b7c4ff'
  secondary: '#585e6e'
  on-secondary: '#ffffff'
  secondary-container: '#dce2f5'
  on-secondary-container: '#5d6474'
  tertiary: '#952200'
  on-tertiary: '#ffffff'
  tertiary-container: '#bf3003'
  on-tertiary-container: '#ffddd5'
  error: '#ba1a1a'
  on-error: '#ffffff'
  error-container: '#ffdad6'
  on-error-container: '#93000a'
  primary-fixed: '#dde1ff'
  primary-fixed-dim: '#b7c4ff'
  on-primary-fixed: '#001452'
  on-primary-fixed-variant: '#0038b6'
  secondary-fixed: '#dce2f5'
  secondary-fixed-dim: '#c0c6d8'
  on-secondary-fixed: '#151c29'
  on-secondary-fixed-variant: '#404756'
  tertiary-fixed: '#ffdbd2'
  tertiary-fixed-dim: '#ffb4a1'
  on-tertiary-fixed: '#3c0800'
  on-tertiary-fixed-variant: '#891e00'
  background: '#fbf8ff'
  on-background: '#191b25'
  surface-variant: '#e1e1ef'
typography:
  display-lg:
    fontFamily: Inter
    fontSize: 48px
    fontWeight: '700'
    lineHeight: 56px
    letterSpacing: -0.02em
  headline-lg:
    fontFamily: Inter
    fontSize: 32px
    fontWeight: '600'
    lineHeight: 40px
  headline-lg-mobile:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: '600'
    lineHeight: 32px
  headline-md:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: '600'
    lineHeight: 32px
  body-lg:
    fontFamily: Inter
    fontSize: 18px
    fontWeight: '400'
    lineHeight: 28px
  body-md:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: '400'
    lineHeight: 24px
  label-xl:
    fontFamily: Inter
    fontSize: 20px
    fontWeight: '600'
    lineHeight: 24px
  label-md:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '500'
    lineHeight: 20px
    letterSpacing: 0.01em
  mono-price:
    fontFamily: Inter
    fontSize: 20px
    fontWeight: '700'
    lineHeight: 24px
    letterSpacing: -0.01em
rounded:
  sm: 0.125rem
  DEFAULT: 0.25rem
  md: 0.375rem
  lg: 0.5rem
  xl: 0.75rem
  full: 9999px
spacing:
  unit: 8px
  touch-target-min: 48px
  action-target-lg: 80px
  gutter: 16px
  margin-mobile: 16px
  margin-tablet: 24px
  container-padding: 24px
---

## Brand & Style
The design system is engineered for high-stakes retail and hospitality environments where speed and reliability are paramount. The brand personality is authoritative and functional, prioritizing clarity over decoration. 

The aesthetic leverages a **Modern Corporate** style with **High-Contrast** accents. It utilizes large hit areas and a clean, structured interface to minimize cognitive load during peak transaction hours. The emotional response should be one of confidence and precision—ensuring the user feels in total control of the hardware and the transaction flow.

## Colors
The palette is built on a high-contrast foundation to ensure legibility under various lighting conditions (from bright outdoor stalls to dimly lit restaurants). 

- **Primary (Electric Blue):** Reserved exclusively for high-intent actions like "Pay," "Confirm," and "Complete Order."
- **Secondary (Deep Charcoal):** Used for primary text and iconography to provide maximum contrast against the light background.
- **Surface Tiers:** Uses subtle shifts in gray to separate the "Order Tray" from the "Product Catalog."
- **Status Indicators:** Vibrant, semantic colors for connectivity and stock status, utilizing high-chroma values to catch the eye immediately.

## Typography
Inter is chosen for its exceptional legibility and tall x-height, which is critical for glanceable data on tablets. 

- **Numerical Data:** Price points and quantities use `mono-price` styling, ensuring that numbers align vertically in tables and receipts for easy scanning.
- **Action Labels:** Large, semi-bold labels are used on buttons to ensure readability at arm's length.
- **Hierarchy:** Dramatic contrast between `display-lg` (Order Totals) and `body-md` (Line-item details) helps users focus on the most important information first.

## Layout & Spacing
This design system utilizes a **Fixed Sidebar + Fluid Content** model for tablet, and a **Stacked View** for mobile. 

- **The Grid:** A 12-column grid on tablet (8 columns for catalog, 4 columns for the persistent "Current Order" sidebar). On mobile, a single-column layout with a sticky "View Cart" footer.
- **Touch Targets:** A strict minimum of 48px is enforced for all interactive elements. Critical flow buttons (e.g., "Add to Cart" or "Charge") utilize the 80px `action-target-lg` to prevent misses during fast-paced operations.
- **Spacing Rhythm:** Based on an 8px baseline. Use 16px (2 units) for gutters and 24px (3 units) for major section padding.

## Elevation & Depth
Depth is used sparingly to maintain the "flat and fast" professional feel. 

- **Tonal Layers:** The main background is `neutral-bg`. Content containers use pure white (#FFFFFF) with a very thin 1px border (#E5E7EB) to define boundaries.
- **Ambient Shadows:** Only used for "floating" elements like Modals or Contextual Menus. Shadows are tight and neutral (0px 4px 12px, 5% opacity black).
- **Active State:** When a product tile is pressed, it should shift from white to a light gray tint or display a 2px primary-colored inner stroke to provide immediate tactile feedback without needing complex 3D effects.

## Shapes
The design system uses a **Soft (0.25rem)** rounding philosophy. 

This provides a modern, approachable feel while maintaining a professional, "tool-like" rigor. Large action buttons may scale up to `rounded-lg` (0.5rem) to differentiate them from the more structural, sharper layout containers. Input fields and data cells should remain consistently at 4px (0.25rem) to maximize internal screen real estate for text.

## Components
- **Primary Action Buttons:** 80px height, Electric Blue background, white `label-xl` text. Always positioned in the bottom-right "strike zone" for thumb/hand ergonomics.
- **Product Tiles:** Cards containing a product name and price. They must have a minimum height of 96px to allow for easy tapping.
- **Data Tables:** Used for inventory and history. Rows must be at least 56px high. Use Zebra-striping (F9FAFB) for long lists to assist horizontal scanning. High-contrast secondary text for secondary data points like "SKU" or "Tax Category."
- **Status Badges:** Small, pill-shaped indicators. Use a "Dot + Label" pattern for connectivity (e.g., a green dot for "Online").
- **Quantity Steppers:** Large +/- targets flanking the central number, ensuring that adjusting an order is a high-confidence action.
- **Input Fields:** Heavy 2px borders when focused to ensure the cursor position is never in doubt.