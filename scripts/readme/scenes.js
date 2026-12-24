/**
 * The pictures of the README, one scene each. A scene starts from a connected tab
 * whose index is built, and leaves nothing open that the next one would trip over.
 *
 * A new picture is an entry here, and <!-- image:name --> in README.md.
 *   alt   what is on it, for those who do not see it (written to the README)
 *   play  drives the page; session.picture / session.animation keep it
 */
'use strict';

const REVENUE = `SELECT c.Name, c.City, COUNT(*) AS Orders, SUM(o.Total) AS Revenue
FROM Sales.Orders o
JOIN Sales.Customers c ON c.CustomerID = o.CustomerID
WHERE o.Status = 'shipped'
GROUP BY c.Name, c.City
ORDER BY Revenue DESC;`;

const openObject = (page, name) => page.click(`.object-item[data-qualified-name="${name}"]`);
const sidePanel = async (page, shown) => {
    if (await page.locator('#sqlFilesPanel').isVisible() !== shown) await page.click('#queryFilesBtn');
};
// A row of the Instance panel, opened with its arrow.
const openRow = async (page, label) => {
    const row = page.locator('#instanceTree .instance-row', { hasText: new RegExp(`^\\s*${label}(\\s*\\(\\d+\\))?\\s*$`) }).first();
    await row.click();
    if (await row.getAttribute('aria-expanded') !== 'true') await page.page().keyboard.press('ArrowRight');
};
const dragUp = async (session, selector, pixels) => {
    const box = await session.page.locator(selector).boundingBox();
    const { mouse } = session.window;
    await mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await mouse.down();
    await mouse.move(box.x + box.width / 2, box.y + box.height / 2 - pixels, { steps: 5 });
    await mouse.up();
};
const layoutDone = page => page.waitForFunction(() => {
    const graph = document.getElementById('footprintSchemaGraph');
    return graph.querySelector('canvas') && !graph.classList.contains('fp-layout-pending');
});
// The text of the editor, replaced in one go.
const setQuery = async (session, sql) => {
    await session.page.click('#queryInput .cm-content');
    await session.window.keyboard.press('Control+A');
    await session.window.keyboard.insertText(sql);
    await session.window.keyboard.press('Escape');
};

const SCENES = [
    {
        name: 'footprint', kind: 'gif',
        alt: 'The code of Sales.PlaceOrder writes two tables; its Table footprint shows five more, reached through three triggers',
        async play(session) {
            const { page } = session;
            await page.click('[data-tab=explorer]');
            await openObject(page, 'Sales.PlaceOrder');
            await page.click('[data-details-tab=code]');
            await session.wait(900);
            await session.animation('footprint', async () => {
                await session.wait(2200);
                await session.click('#writeFootprintBtn');
                await page.waitForSelector('#writeFootprintGraph canvas');
                await session.wait(5000);
            });
            await page.click('#writeFootprintCloseBtn');
        }
    },
    {
        name: 'query', kind: 'gif',
        alt: 'A query typed with the autocompletion, run, and its rows',
        async play(session) {
            const { page, window } = session;
            await page.click('[data-tab=query]');
            await sidePanel(page, true);
            await page.click('#queryInput .cm-content');
            await session.wait(500);
            const accept = async (typed, label) => {
                await session.type(typed, 90);
                await page.locator('.sql-autocomplete .ac-item', { hasText: label }).first().waitFor();
                await session.wait(650);
                await window.keyboard.press('Tab');
                await session.wait(250);
            };
            await session.animation('query', async () => {
                await session.wait(500);
                await session.type('SELECT * FROM ');
                await accept('CustRev', 'CustomerRevenue');
                await session.type(' WHERE ');
                await accept('Coun', 'Country');
                await session.type(" <> 'US' ORDER BY ");
                await accept('Rev', 'Revenue');
                await session.type(' DESC');
                await window.keyboard.press('Escape');
                await session.click('#runQueryBtn');
                await page.waitForSelector('#queryResultsContainer table tbody tr');
                await session.wait(3000);
            });
        }
    },
    {
        name: 'designer', kind: 'gif',
        alt: 'The table designer: a column is added and the type of UnitPrice changes; the script beside the form drops its CHECK constraint and puts it back',
        async play(session) {
            const { page } = session;
            await page.click('[data-tab=explorer]');
            await openObject(page, 'Catalog.Products');
            await page.click('#designTableBtn');
            await page.waitForSelector('#dbDesignerColumns .db-des-name');
            await session.wait(800);
            await session.animation('designer', async () => {
                await session.wait(1200);
                await session.click('#dbDesignerAddColumn');
                await session.type('LoyaltyPoints', 70);
                await session.wait(1200);
                await session.click(page.locator('#dbDesignerColumns .db-des-args').nth(3));
                await session.window.keyboard.press('Control+A');
                await session.type('12,4', 120);
                await session.wait(4000);
            });
            await page.click('#dbDesignerCancel');
            await page.click('#dbDesignerLeaveDiscard');
        }
    },
    {
        name: 'plan', kind: 'png',
        alt: 'The actual execution plan of a query, with the Instance panel on the left',
        async play(session) {
            const { page } = session;
            await page.click('[data-tab=query]');
            await sidePanel(page, true);
            await setQuery(session, REVENUE);
            await page.click('#includeActualPlanToggle');
            await page.click('#runQueryBtn');
            await page.click('.result-tab:has-text("Plan")');
            await page.click('[data-plan-subtab=diagram]');
            // The database is open in the panel, and the plan has room.
            await openRow(page, 'WayfarerShop');
            await openRow(page, 'Tables');
            await dragUp(session, '#querySplitter', 230);
            await page.click('#queryInput .cm-content');
            await session.window.keyboard.press('Control+End');
            await session.wait(1200);
            await session.picture('plan');
        }
    },
    {
        name: 'explorer', kind: 'png',
        alt: 'The Explorer on Sales.Orders: its columns, and the objects that use the column Status, with a pencil on those that write it',
        async play(session) {
            const { page } = session;
            await page.click('[data-tab=explorer]');
            await openObject(page, 'Sales.Orders');
            await page.click('[data-details-tab=structure]');
            await page.click('tr:has-text("Status") .col-usage-btn');
            await session.wait(600);
            await session.picture('explorer');
            await page.click('#columnUsageModalCloseBtn');
        }
    },
    {
        name: 'schema', kind: 'png',
        alt: 'The schema around a procedure, laid out with its keys and foreign keys',
        async play(session) {
            const { page } = session;
            await page.click('[data-tab=explorer]');
            await openObject(page, 'Sales.PlaceOrder');
            await page.click('#writeFootprintBtn');
            await page.waitForSelector('#writeFootprintGraph canvas');
            await page.click('.fp-tab[data-fptab=schema]');
            await layoutDone(page);
            await session.wait(1500);
            await session.picture('schema');
            await page.click('#writeFootprintCloseBtn');
        }
    },
    {
        name: 'compare', kind: 'png',
        alt: 'Compare: what differs between two versions of the database, with the code of a changed procedure side by side',
        async play(session, { previous }) {
            const { page } = session;
            await page.click('[data-tab=compare]');
            await page.waitForFunction(name => [...document.getElementById('compareReference').options].some(o => o.textContent.includes(name)), previous);
            const value = await page.locator('#compareReference option', { hasText: previous }).first().getAttribute('value');
            await page.selectOption('#compareReference', value);
            await page.click('#compareRunBtn');
            await page.click('.compare-row:has-text("CancelOrder")');
            await session.wait(800);
            await session.picture('compare');
        }
    },
    {
        name: 'management', kind: 'png',
        alt: 'The overview of the server: health findings, backups, processor, blocking, and what to fix first',
        async play(session) {
            const { page } = session;
            await page.click('[data-tab=management]');
            await sidePanel(page, false);
            await page.waitForSelector('.overview-tile');
            await session.wait(1200);
            await session.picture('management');
        }
    }
];

module.exports = { SCENES };
