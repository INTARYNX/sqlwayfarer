/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';

const ExecutionProof = require('../../database/ExecutionProof');

// === The Proof tab of the footprint ===
//
// Runs a call the user reads and confirms, in a transaction that is rolled back, and sends
// what it really touched. The confirmation comes every time: it is a real execution.

const CALL_SCRIPT = { P: ['Procedure', 'exec'], FN: ['Function', 'select'], IF: ['Function', 'select'], TF: ['Function', 'select'], V: ['View', 'select'] };
const CAUTIONS = {
    transaction: modules => `COMMIT or ROLLBACK is in the code of ${modules}. Code that ends more transactions than it opened keeps a part of its changes.`,
    outside: modules => `${modules} can act outside of the database (another server, a program, a file, the network): that is not undone.`,
    job: modules => `${modules} can start a job of SQL Server Agent: that is not undone.`
};
const named = modules => (modules.length > 3 ? `${modules.slice(0, 3).join(', ')} and ${modules.length - 3} more` : modules.join(', '));

class ProofHandlers {
    constructor(post, { proof, scriptGenerator, confirm, getServerName, isProduction }) {
        this._post = post;
        this._proof = proof;
        this._scriptGenerator = scriptGenerator;
        this._confirm = confirm;
        this._getServerName = getServerName;
        this._isProduction = isProduction;
        this._running = null;
    }

    dispose() { this.handleCancel(); }

    // The call the form starts from.
    async handleGetCall(database, objectName, type) {
        let call = '';
        try {
            const script = CALL_SCRIPT[String(type || '').trim()];
            call = script
                ? await this._scriptGenerator.generateScript(database, objectName, ...script)
                : `-- Write a statement that fires ${objectName}.`;
        } catch (error) {
            call = `-- The call could not be written: ${error.message.replace(/\s+/g, ' ')}`;
        }
        this._post({ command: 'proofCall', database, objectName, call });
    }

    async handleRun(database, objectName, call) {
        const fail = (message, cancelled = false) => this._post({ command: 'proofFailed', database, objectName, message, cancelled });
        if (this._running) { fail('A run is not over yet.'); return; }
        const controller = this._running = new AbortController();
        try {
            const cautions = new Map((await this._proof.cautions(database, objectName)).map(c => [c.kind, c.modules]));
            for (const { kind } of ExecutionProof.cautionsOf(call)) cautions.set(kind, [...(cautions.get(kind) || []), 'the call itself']);
            const production = this._isProduction();
            const detail = [
                'This is a real execution. It runs in a transaction that is rolled back at the end.',
                'Until then, what it changes is locked for the others. The identity values and the sequence numbers it uses are lost.',
                ...[...cautions].map(([kind, modules]) => `⚠ ${CAUTIONS[kind](named(modules))}`)
            ].join('\n\n');
            const where = `${database} on ${this._getServerName()}`;
            if (!(await this._confirm(production ? `PRODUCTION: run this call in ${where}?` : `Run this call in ${where}?`, detail, 'Run and Roll Back'))) { fail('', true); return; }
            if (controller.signal.aborted) { fail('', true); return; }
            this._post({ command: 'proofProgress', database, objectName, plans: 0 });
            const result = await this._proof.run(database, call, {
                objectName,
                signal: controller.signal,
                onProgress: plans => this._post({ command: 'proofProgress', database, objectName, plans })
            });
            this._post({ command: 'proofResult', database, objectName, result });
        } catch (error) {
            fail(error.message);
        } finally {
            this._running = null;
        }
    }

    handleCancel() {
        if (this._running) this._running.abort();
    }
}

module.exports = ProofHandlers;
