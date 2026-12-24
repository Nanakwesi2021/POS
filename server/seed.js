// Starting catalog and staff for a new install. Credentials are hashed before storage
// and every seeded account must change its PIN at first sign-in.

const crypto = require('crypto');
const { hashSecret } = require('./security');
const { nextEntry } = require('./audit');
const { ensureBranches } = require('./modules/branches');

const SEED_PRODUCTS = [
    {
        "id": 1,
        "sku": "CMP-001",
        "barcode": "078912300001",
        "name": "Coffee Maker Pro",
        "category": "Appliances",
        "price": 129.99,
        "cost": 58.5,
        "stock": 24,
        "reorderLevel": 10,
        "image": "https://lh3.googleusercontent.com/aida-public/AB6AXuBOt-g-0maP0Qg82zoSD-KbwQKFAavO84xf_OgY4G8z5eZUfKE0W_lpy5sFmWsPIUculT5bPo9RDql-KIcxcHmcNfSaB6D_5EYso9BrrrQXGLkrT1ZtiIbA51jNCP-yIgXqSFd9YzMNosev1ybKNlS_0Qvjs8dkNp8bZ-vz0sxNcYFs-LYHWAR-fkL6qvy1nbdprOkBJjtli3m0S-RH_BM6FBaIY3SBlXSdXqjn9-U0cUb1M8_zsjfXvX6oc6NFdlHPPV5Y5wEusvbu"
    },
    {
        "id": 2,
        "sku": "LBC-002",
        "barcode": "078912300002",
        "name": "Leather Briefcase",
        "category": "Accessories",
        "price": 89.5,
        "cost": 40.27,
        "stock": 8,
        "reorderLevel": 10,
        "image": "https://lh3.googleusercontent.com/aida-public/AB6AXuCc17I613YLb4Qjy20ciy_SJQQnfcr_k0Q1F2eWLbaIAOg4PLCHFrraKLZeoxiO3MAZCesjwRszaDEBkoJ-TZaKumxlZsmc_WiNNBvVHmagkzSxSYOU_XuSwSgPWve5KOrYxmox_KL2RoJKI8k-WwQfSduNQcb_vpJuGE1G7FfR4Qu9o781sugnZ3vGLXc9WcVZw72iAKHSZ1DeCEA-ERmC-oKR8URK8q9J5c_Syj9cUAYQ9Y-WLfQTJAwXxwAfqrkBQKfcWosnG7A2"
    },
    {
        "id": 3,
        "sku": "WLH-003",
        "barcode": "078912300003",
        "name": "Wireless Headset",
        "category": "Electronics",
        "price": 249.0,
        "cost": 112.05,
        "stock": 15,
        "reorderLevel": 10,
        "image": "https://lh3.googleusercontent.com/aida-public/AB6AXuDsxVJXyJ48XltuhKoL7LT9vQtMEwMrnCXtgGNyehSDTbqE3GnV3tyc6QNSPEOblwcJE66bJmfQlIrraCzaUp2GXTHpkynZUbWdQ_u6M_E3426_N2hYeHG62GMy4aGSZuyJ6Yzi1NmH8xsg3qcPDo9QmOREKKa2j0W41WznXXCO1IbOiJGPHh-Qwt55bJU5f173Ustqh-nN5TgZ5gcu81sqwitzpsMfaGZ8fwfI6EMhAAojhFp6WvK1dXL581lWJvdxtxJhE5IWdnJ0"
    },
    {
        "id": 4,
        "sku": "SW4-004",
        "barcode": "078912300004",
        "name": "Smart Watch v4",
        "category": "Electronics",
        "price": 399.99,
        "cost": 180.0,
        "stock": 42,
        "reorderLevel": 10,
        "image": "https://lh3.googleusercontent.com/aida-public/AB6AXuBUI0E9q0ITXvAAuwgQ4dHYCQiutMw3SAX0N-WzyWL3SjExEBfTHfiY5vBcoCmW48QV8aJZsNQ_NY25H6Inhh3xXr5ANpfGS8VdJ6i7Ysb3xgnhMy4yuCdxRtqFyyvPeUuDlxUvOfcrk9vFtorP6upk2oDVAOA6JJgmZQfY2yFq5Br3BwSSDzPTWHbFTmC-dPWkqb29fFXumRU3j72x5hM4ZDv8AwdDC_boStV6irqpkCOxl0WDkWRlSx-573Vy0TJNjgq8kJGbjEkr"
    },
    {
        "id": 5,
        "sku": "CMS-005",
        "barcode": "078912300005",
        "name": "Ceramic Mug Set",
        "category": "Kitchenware",
        "price": 34.0,
        "cost": 15.3,
        "stock": 150,
        "reorderLevel": 10,
        "image": "https://lh3.googleusercontent.com/aida-public/AB6AXuAt3fY2mGedUt4E7CHMV4bpaJUph-6RJagfPMm2soM4m5SXwS7KNDORUptQW9CTECs4ODoO9fbbYTgvC_ON4VhTNVwVqO9kcb34qOU6zf0YkAXzEkaaiqz-ZdCjYYNtQWZSqYAOJph1_luyCWO9M4zLqmPwP_0BOVRurtu5CWU8LubhFMy0-E2wlnT3dzJdwHDeHl_nmQA81PPLmfnFgeBtqyUNCqPzChL9RqSsaZXwSrooeXzxXXGVgatLNvStXD1psm7DdtuLA0hx"
    },
    {
        "id": 6,
        "sku": "BTS-006",
        "barcode": "078912300006",
        "name": "Bluetooth Speaker",
        "category": "Electronics",
        "price": 119.0,
        "cost": 53.55,
        "stock": 31,
        "reorderLevel": 10,
        "image": "https://lh3.googleusercontent.com/aida-public/AB6AXuDLuP0AGQ3lzSj2-P6mMeCI21TbMVLc9kak3AJvwtW_7Q2UMDnD1AHg2bOqiexsevRv47lAv4s3G5wiZYwS3s-_9f_G4tqgr5p3TRGGBRzUtu0_bJOj-70lTOuWEQhRB_CIkyV8UYf1ar1up2BgAMLcrJHsv2sYmBPYUTP0svB4Ncc5MUZB61w11HjmPg3skL9_Sb79B1hDvsB8dReh3XZrNoDAf16GU-d4aUXguydviLC_u-rGwd9IQadxFnXRQn71xBil6ws77lJx"
    }
];

const SEED_USERS = [
    { id: "EMP-901", name: "Sarah Jenkins", email: "sarah@omnipos.io", role: "Admin", pin: "1234", status: "Active" },
    { id: "EMP-902", name: "Alex Mercer", email: "alex@omnipos.io", role: "Manager", pin: "2468", status: "Active" },
    { id: "EMP-903", name: "David Chen", email: "david@omnipos.io", role: "Cashier", pin: "5678", status: "Active" },
    { id: "EMP-904", name: "Elena Rostova", email: "elena@omnipos.io", role: "Cashier", pin: "9999", status: "Inactive" }
];

const SEED_PROMOTIONS = [
    { code: "SAVE10", type: "percent", value: 10, active: true, description: "10% off" },
    { code: "SUMMER20", type: "percent", value: 20, active: true, description: "20% off" },
    { code: "VIP50", type: "fixed", value: 50, active: true, description: "50 off" },
    { code: "FREESHIP", type: "fixed", value: 10, active: true, description: "10 off" }
];

const SEED_STORE = {
    name: "OmniPOS Flagship Store",
    branchCode: "BR-MAIN-01",
    taxId: "VAT-8940291-US",
    address: "742 Evergreen Terrace, Sector 4",
    phone: "+1 (555) 019-2831",
    taxRate: 8.5,
    currency: "USD",
    maxDiscountPercent: 25,
    receiptFooter: "Keep your receipt for returns within 30 days."
};

/** Everything a store starts with, ready to be saved. */
function build({ store, products, promotions, users }) {
    const state = { store, counters: { receipt: 0, refund: 0 }, pinSalt: crypto.randomBytes(16).toString('hex') };
    const data = ensureBranches({ store, products, users });
    return {
        state,
        catalog: { products, promotions, users, branches: data.branches },
        history: { auditLogs: [nextEntry(state, 'SYSTEM', 'Database created')] }
    };
}

const newUser = ({ pin, ...user }) => ({ ...user, pinHash: hashSecret(pin), mustChangePin: true, tokenVersion: 0, createdAt: new Date().toISOString() });

/** The first store of a new install: demo products and staff. */
function demoStore() {
    return build({
        store: { ...SEED_STORE },
        products: SEED_PRODUCTS.map(p => ({ ...p, active: true })),
        promotions: SEED_PROMOTIONS.map(p => ({ ...p })),
        users: SEED_USERS.map(newUser)
    });
}

/** A hosted customer's store: no products, and one admin holding a one-time PIN. */
function emptyStore({ storeName, currency, taxRate, adminName, adminEmail, adminPin }) {
    const rate = taxRate === undefined || taxRate === '' ? NaN : Number(taxRate);
    return build({
        store: { ...SEED_STORE, name: storeName, branchCode: 'MAIN', taxId: '', address: '', phone: '',
            currency: /^[A-Z]{3}$/.test(currency || '') ? currency : SEED_STORE.currency,
            taxRate: Number.isFinite(rate) ? Math.min(50, Math.max(0, rate)) : 0,
            receiptFooter: 'Thank you for shopping with us.' },
        products: [],
        promotions: [],
        users: [newUser({ id: 'EMP-001', name: adminName, email: adminEmail || '', role: 'Admin', status: 'Active', pin: adminPin })]
    });
}

module.exports = { demoStore, emptyStore,  SEED_PRODUCTS, SEED_USERS, SEED_PROMOTIONS, SEED_STORE };
