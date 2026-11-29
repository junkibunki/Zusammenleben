/// <reference path="../pb_data/types.d.ts" />

// MCP-Server fuer Claude. Die Logik und warum sie ueber die eigene REST-API
// laeuft, steht in mcp-lib.js; die Einrichtung im README.

routerAdd(
	'POST',
	'/api/mcp',
	(e) => require(`${__hooks}/mcp-lib.js`).handle(e),
	$apis.requireAuth('users')
);

// Einen SSE-Kanal fuer Nachrichten vom Server bietet dieser Server nicht an;
// das Protokoll sieht dafuer 405 vor. Sitzungen gibt es auch keine zu beenden.
const mcpNotAllowed = (e) => {
	e.response.header().set('Allow', 'POST');
	return e.json(405, { message: 'Nur POST.' });
};
routerAdd('GET', '/api/mcp', mcpNotAllowed);
routerAdd('DELETE', '/api/mcp', mcpNotAllowed);
