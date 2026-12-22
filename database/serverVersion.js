'use strict';

// === Version and edition of the server =====================================
// What the Management and Agent tabs adapt to: the major version (14 is SQL Server
// 2017, 15 is 2019, 16 is 2022, 17 is 2025), the engine edition and the edition.

const ENGINE_SQL = `SELECT CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition,
       CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS product_version,
       CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition`;

// Azure SQL Database and Managed Instance: always up to date, their version number says nothing.
const AZURE_EDITIONS = [5, 8];
const EXPRESS = 4;

function describeEngine(row) {
    const values = row || {};
    const engineEdition = values.engine_edition == null ? NaN : Number(values.engine_edition);
    const major = parseInt(values.product_version, 10);
    return {
        engineEdition: Number.isFinite(engineEdition) ? engineEdition : null,
        version: Number.isFinite(major) && !AZURE_EDITIONS.includes(engineEdition) ? major : null,
        edition: values.edition ? String(values.edition) : null
    };
}

// The Express and Web editions read a compressed backup but cannot write one.
function writesCompressedBackups(engine) {
    return engine.engineEdition !== EXPRESS && !/^Web\b/i.test(engine.edition || '');
}

module.exports = { ENGINE_SQL, describeEngine, writesCompressedBackups };
