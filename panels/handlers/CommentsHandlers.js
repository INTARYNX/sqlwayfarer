'use strict';

class CommentsHandlers {
    constructor(postMessage, commentsService, { confirm = async () => true, isProduction = () => false, getServerName = () => '' } = {}) {
        this._post = postMessage;
        this._commentsService = commentsService;
        this._confirm = confirm;
        this._isProduction = isProduction;
        this._getServerName = getServerName;
    }

    // A description is written at once, not through a script: what is lost, or what is changed in
    // production, is asked first. Here, since a page cannot open a dialog of its own.
    async _allowed(database, target, description) {
        const deletes = !String(description || '').trim();
        const production = this._isProduction();
        if (!deletes && !production) return true;
        const question = `${production ? 'PRODUCTION: ' : ''}${deletes ? 'Delete' : 'Change'} the description of ${target}?`;
        return this._confirm(question, `In ${database}, on ${this._getServerName()}. It is done at once.`, deletes ? 'Delete' : 'Change');
    }

    _declined(command, details) {
        this._post({ command, success: false, cancelled: true, message: 'Nothing was changed.', ...details });
    }

    async handleGetTableExtendedProperties(database, tableName) {
        try {
            const properties = await this._commentsService.getTableExtendedProperties(database, tableName);
            this._post({ command: 'tableExtendedPropertiesResult', tableName, properties });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get table extended properties: ${error.message}` });
        }
    }

    async handleGetObjectExtendedProperties(database, objectName, objectType) {
        try {
            const properties = await this._commentsService.getObjectExtendedProperties(database, objectName, objectType);
            this._post({ command: 'objectExtendedPropertiesResult', objectName, objectType, properties });
        } catch (error) {
            this._post({ command: 'error', message: `Failed to get object extended properties: ${error.message}` });
        }
    }

    async handleUpdateTableDescription(database, tableName, description) {
        try {
            if (!(await this._allowed(database, tableName, description))) return this._declined('updateDescriptionResult', { type: 'table', tableName });
            const result = await this._commentsService.updateTableDescription(database, tableName, description);
            this._post({ command: 'updateDescriptionResult', success: result.success, message: result.message, type: 'table', tableName });
        } catch (error) {
            this._post({ command: 'updateDescriptionResult', success: false, message: `Failed to update table description: ${error.message}`, type: 'table', tableName });
        }
    }

    async handleUpdateColumnDescription(database, tableName, columnName, description) {
        try {
            if (!(await this._allowed(database, `${tableName}.${columnName}`, description))) return this._declined('updateDescriptionResult', { type: 'column', tableName, columnName });
            const result = await this._commentsService.updateColumnDescription(database, tableName, columnName, description);
            this._post({ command: 'updateDescriptionResult', success: result.success, message: result.message, type: 'column', tableName, columnName });
        } catch (error) {
            this._post({ command: 'updateDescriptionResult', success: false, message: `Failed to update column description: ${error.message}`, type: 'column', tableName, columnName });
        }
    }

    async handleUpdateObjectDescription(database, objectName, objectType, description) {
        try {
            if (!(await this._allowed(database, objectName, description))) return this._declined('updateDescriptionResult', { type: 'object', objectName });
            const result = await this._commentsService.updateObjectDescription(database, objectName, objectType, description);
            this._post({ command: 'updateDescriptionResult', success: result.success, message: result.message, type: 'object', objectName });
        } catch (error) {
            this._post({ command: 'updateDescriptionResult', success: false, message: `Failed to update object description: ${error.message}`, type: 'object', objectName });
        }
    }

    async handleDeleteTableDescription(database, tableName) {
        try {
            if (!(await this._allowed(database, tableName, ''))) return this._declined('deleteDescriptionResult', { type: 'table', tableName });
            const result = await this._commentsService.deleteTableDescription(database, tableName);
            this._post({ command: 'deleteDescriptionResult', success: result.success, message: result.message, type: 'table', tableName });
        } catch (error) {
            this._post({ command: 'deleteDescriptionResult', success: false, message: `Failed to delete table description: ${error.message}`, type: 'table', tableName });
        }
    }

    async handleDeleteColumnDescription(database, tableName, columnName) {
        try {
            if (!(await this._allowed(database, `${tableName}.${columnName}`, ''))) return this._declined('deleteDescriptionResult', { type: 'column', tableName, columnName });
            const result = await this._commentsService.deleteColumnDescription(database, tableName, columnName);
            this._post({ command: 'deleteDescriptionResult', success: result.success, message: result.message, type: 'column', tableName, columnName });
        } catch (error) {
            this._post({ command: 'deleteDescriptionResult', success: false, message: `Failed to delete column description: ${error.message}`, type: 'column', tableName, columnName });
        }
    }
}

module.exports = CommentsHandlers;
