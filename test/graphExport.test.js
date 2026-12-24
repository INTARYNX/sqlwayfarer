const assert = require('assert');
const GraphExport = require('../webview/graphExport');

function fakeNode(props) {
	return {
		id: () => props.id,
		position: () => ({ x: props.x, y: props.y }),
		outerWidth: () => props.width,
		outerHeight: () => props.height,
		data: key => (props.data || {})[key],
		visible: () => props.visible !== false,
		pstyle: name => ({ value: (props.style || {})[name] })
	};
}

function fakeEdge(props) {
	const source = fakeNode({ id: props.source, x: props.x1, y: props.y1, width: 100, height: 40 });
	const target = fakeNode({ id: props.target, x: props.x2, y: props.y2, width: 100, height: 40 });
	return {
		id: () => props.id,
		source: () => source,
		target: () => target,
		data: key => (props.data || {})[key],
		visible: () => props.visible !== false,
		pstyle: name => ({ value: (props.style || {})[name] })
	};
}

function fakeCy(nodes, edges, pngResult) {
	return {
		nodes: () => nodes,
		edges: () => edges,
		png: options => (typeof pngResult === 'function' ? pngResult(options) : pngResult)
	};
}

suite('graphExport: SVG and PNG', () => {
	test('SVG text is escaped', () => {
		assert.strictEqual(GraphExport.escapeXml('a < b & "c"'), 'a &lt; b &amp; &quot;c&quot;');
	});

	test('describe reads the visible nodes and edges with their computed styles', () => {
		const nodes = [
			fakeNode({ id: 'n1', x: 100, y: 50, width: 120, height: 40, data: { label: 'dbo.Orders' }, style: { 'background-color': '#0e639c', 'border-color': '#3794ff', 'border-width': 2, color: '#fff', 'font-size': 11 } }),
			fakeNode({ id: 'hidden', x: 0, y: 0, width: 10, height: 10, visible: false })
		];
		const edges = [
			fakeEdge({ id: 'e1', source: 'n1', target: 'n1', x1: 100, y1: 50, x2: 300, y2: 50, data: { label: 'Orders.Id = Lines.Id' }, style: { 'line-color': '#4a9eda', width: 1.8, 'line-style': 'dashed', 'target-arrow-shape': 'triangle', color: '#9ecbff', 'font-size': 9 } })
		];
		const description = GraphExport.describe(fakeCy(nodes, edges));
		assert.strictEqual(description.nodes.length, 1);
		assert.strictEqual(description.nodes[0].label, 'dbo.Orders');
		assert.strictEqual(description.nodes[0].strokeWidth, 2);
		assert.strictEqual(description.edges.length, 1);
		assert.strictEqual(description.edges[0].dashed, true);
		assert.strictEqual(description.edges[0].arrow, true);
		assert.strictEqual(description.edges[0].label, 'Orders.Id = Lines.Id');
	});

	test('buildSvg draws the background, the nodes with their label lines and the edges with their arrow', () => {
		const description = GraphExport.describe(fakeCy([
			fakeNode({ id: 'n1', x: 100, y: 50, width: 120, height: 40, data: { label: 'dbo.Orders\nvia dbo.pOrders' }, style: { 'background-color': '#0e639c', 'border-color': '#3794ff', 'border-width': 2, color: '#ffffff', 'font-size': 11 } }),
			fakeNode({ id: 'n2', x: 340, y: 50, width: 100, height: 40, data: { label: 'dbo.<Lines>' }, style: { 'background-color': '#5a6673', 'border-color': '#3794ff', 'border-width': 1, color: '#ffffff', 'font-size': 11, shape: 'ellipse' } })
		], [
			fakeEdge({ id: 'e1', source: 'n1', target: 'n2', x1: 100, y1: 50, x2: 340, y2: 50, data: { label: 'Orders.Id = Lines.Id' }, style: { 'line-color': '#4a9eda', width: 1.8, 'line-style': 'solid', 'target-arrow-shape': 'triangle', color: '#9ecbff', 'font-size': 9 } })
		]));
		const svg = GraphExport.buildSvg(description);
		assert.ok(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
		assert.ok(svg.includes('<svg xmlns="http://www.w3.org/2000/svg"'));
		assert.ok(svg.includes('fill="#1e1e1e"'));
		assert.ok(svg.includes('>dbo.Orders</text>'));
		assert.ok(svg.includes('>via dbo.pOrders</text>'));
		assert.ok(svg.includes('>dbo.&lt;Lines&gt;</text>'));
		assert.ok(svg.includes('<ellipse'));
		assert.ok(svg.includes('<polygon'));
		assert.ok(svg.includes('stroke="#4a9eda"'));
		assert.ok(svg.includes('>Orders.Id = Lines.Id</text>'));
		assert.ok(svg.endsWith('\n</svg>\n'));
	});

	test('an empty graph still gives a valid SVG, and svg() passes through describe()', () => {
		const empty = GraphExport.buildSvg({ nodes: [], edges: [] });
		assert.ok(empty.includes('width="304"') && empty.includes('height="184"'));
		const cy = fakeCy([fakeNode({ id: 'n1', x: 0, y: 0, width: 100, height: 40, data: { label: 'a' }, style: {} })], []);
		assert.strictEqual(GraphExport.svg(cy), GraphExport.buildSvg(GraphExport.describe(cy)));
	});

	test('the colors Cytoscape gives as numbers are colors in the SVG, and a table joined to itself has a loop', () => {
		const cy = fakeCy([
			fakeNode({ id: 'n1', x: 100, y: 50, width: 120, height: 40, data: { label: 'dbo.Staff' }, style: { 'background-color': [14, 99, 156], color: [255, 255, 255] } })
		], [
			fakeEdge({ id: 'e1', source: 'n1', target: 'n1', x1: 100, y1: 50, x2: 100, y2: 50, data: { label: 'Boss = Id' }, style: { 'line-color': [1, 2, 3], width: 2, 'target-arrow-shape': 'triangle' } })
		]);
		const svg = GraphExport.svg(cy);
		assert.ok(svg.includes('fill="rgb(14,99,156)"') && svg.includes('fill="rgb(255,255,255)"'), svg);
		assert.ok(/<path d="M 136 30 C .*stroke="rgb\(1,2,3\)"/.test(svg), svg);
		assert.ok(!svg.includes('<line') && !/fill="\d/.test(svg));
	});

	test('png asks Cytoscape for the full graph and checks it got a PNG data URL', () => {
		let received = null;
		const result = 'data:image/png;base64,AAAA';
		const cy = fakeCy([], [], options => { received = options; return result; });
		assert.strictEqual(GraphExport.png(cy), result);
		assert.strictEqual(received.full, true);
		assert.strictEqual(received.scale, 2);
		assert.strictEqual(received.output, 'base64uri');
		assert.throws(() => GraphExport.png(fakeCy([], [], 'not-a-data-url')), /could not be rendered as PNG/);
	});
});
