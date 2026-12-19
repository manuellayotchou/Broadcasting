// ============================================================
// BroadCastGroup - Connexion MySQL / TiDB Cloud
// Initialisation et mise à niveau automatique du schéma
// Les données existantes sont conservées.
// ============================================================

require('dotenv').config();

const nodeFs = require('fs');
const mysql = require('mysql2/promise');

// ------------------------------------------------------------
// 1. CONFIGURATION DE LA CONNEXION
// ------------------------------------------------------------

const dbHost = process.env.DB_HOST || 'localhost';
const isLocalHost = ['localhost', '127.0.0.1', '::1'].includes(dbHost);

// DB_SSL=true force le SSL, DB_SSL=false le désactive,
// sinon : automatique (SSL actif dès que l'hôte n'est pas local, ex. TiDB Cloud)
const dbSslSetting = String(process.env.DB_SSL || '').toLowerCase();
const useSSL =
    dbSslSetting === 'true' ||
    (dbSslSetting !== 'false' && !isLocalHost);

// Certificat CA facultatif : soit le contenu PEM, soit le chemin d'un fichier .pem
let sslCA;
if (process.env.DB_SSL_CA) {
    const rawCA = process.env.DB_SSL_CA;
    if (rawCA.includes('BEGIN CERTIFICATE')) {
        sslCA = rawCA.replace(/\\n/g, '\n');
    } else if (nodeFs.existsSync(rawCA)) {
        sslCA = nodeFs.readFileSync(rawCA);
    }
}

const dbPort = Number(process.env.DB_PORT) || (isLocalHost ? 3306 : 4000);
const dbName = process.env.DB_NAME || 'broadcast_chat';

const sslOptions = useSSL
    ? {
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        ...(sslCA ? { ca: sslCA } : {})
    }
    : undefined;

const pool = mysql.createPool({
    host: dbHost,
    port: dbPort,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: dbName,

    charset: 'utf8mb4',
    timezone: 'Z',

    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,

    ssl: sslOptions
});

// ------------------------------------------------------------
// 2. CONFIGURATION DU FUSEAU HORAIRE
// ------------------------------------------------------------

pool.pool.on('connection', (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
        if (error) {
            console.error('Erreur configuration UTC :', error.message);
        }
    });
});

// ------------------------------------------------------------
// 3. VÉRIFICATION DES COLONNES
// ------------------------------------------------------------

async function column(table, name) {
    const [rows] = await pool.query(
        `SELECT DATA_TYPE AS type,
                IS_NULLABLE AS nullable
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = ?
         AND COLUMN_NAME = ?`,
        [table, name]
    );

    return rows[0] || null;
}

// ------------------------------------------------------------
// 4. AJOUT AUTOMATIQUE DES COLONNES MANQUANTES
// ------------------------------------------------------------

async function addColumn(table, name, definition) {
    const existing = await column(table, name);

    if (existing) {
        return false;
    }

    await pool.query(
        `ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${definition}`
    );

    console.log(`Colonne ajoutée : ${table}.${name}`);

    return true;
}

// ------------------------------------------------------------
// 4 bis. CRÉATION AUTOMATIQUE DE LA BASE
// Changez simplement DB_NAME : une base neuve est créée au démarrage.
// ------------------------------------------------------------

async function ensureDatabase() {
    if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
        throw new Error(
            `DB_NAME invalide (« ${dbName} ») : lettres, chiffres et _ uniquement.`
        );
    }

    let connection;

    try {
        // Connexion sans base, pour pouvoir la créer si elle n'existe pas
        connection = await mysql.createConnection({
            host: dbHost,
            port: dbPort,
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            charset: 'utf8mb4',
            ssl: sslOptions
        });

        await connection.query(
            `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4`
        );

        console.log(`Base « ${dbName} » prête.`);

    } catch (error) {
        // Pas de droit de création : la base existe peut-être déjà, on continue.
        console.warn(
            `Création de la base « ${dbName} » ignorée : ${error.message}`
        );
    } finally {
        if (connection) {
            await connection.end().catch(() => {});
        }
    }
}

// ------------------------------------------------------------
// 5. INITIALISATION DE LA BASE DE DONNÉES
// ------------------------------------------------------------

async function initDatabase() {

    console.log('Initialisation de la base BroadCastGroup...');

    await ensureDatabase();

    // TABLE USERS
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(50) NOT NULL,
            full_name VARCHAR(100) NULL,
            email VARCHAR(190) NOT NULL UNIQUE,
            password_hash VARCHAR(100) NOT NULL,
            bio VARCHAR(180) NULL,
            avatar_color VARCHAR(20) NOT NULL DEFAULT '#008069',
            last_seen DATETIME NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        ) CHARACTER SET utf8mb4
    `);

    // TABLE CONVERSATIONS
    await pool.query(`
        CREATE TABLE IF NOT EXISTS conversations (
            id INT AUTO_INCREMENT PRIMARY KEY,
            type VARCHAR(10) NOT NULL,
            title VARCHAR(100) NULL,
            description VARCHAR(255) NULL,
            created_by INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        ) CHARACTER SET utf8mb4
    `);

    // TABLE CONVERSATION_MEMBERS
    await pool.query(`
        CREATE TABLE IF NOT EXISTS conversation_members (
            conversation_id INT NOT NULL,
            user_id INT NOT NULL,
            role VARCHAR(10) NOT NULL DEFAULT 'member',
            last_delivered_id INT NOT NULL DEFAULT 0,
            last_read_id INT NOT NULL DEFAULT 0,
            PRIMARY KEY (conversation_id, user_id)
        ) CHARACTER SET utf8mb4
    `);

    // TABLE MESSAGES
    await pool.query(`
        CREATE TABLE IF NOT EXISTS messages (
            id INT AUTO_INCREMENT PRIMARY KEY,
            conversation_id INT NOT NULL,
            sender_id INT NOT NULL,
            msg_type VARCHAR(10) NOT NULL DEFAULT 'text',
            content TEXT NULL,
            file_name VARCHAR(255) NULL,
            file_mime VARCHAR(100) NULL,
            file_data LONGTEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_conv (conversation_id, id)
        ) CHARACTER SET utf8mb4
    `);

    // TABLE CONTACTS
    await pool.query(`
        CREATE TABLE IF NOT EXISTS contacts (
            id INT AUTO_INCREMENT PRIMARY KEY,
            requester_id INT NOT NULL,
            addressee_id INT NOT NULL,
            status VARCHAR(10) NOT NULL DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_contact (requester_id, addressee_id)
        ) CHARACTER SET utf8mb4
    `);

    console.log('Tables principales vérifiées.');

    // --------------------------------------------------------
    // 6. MISE À NIVEAU DES ANCIENNES TABLES
    // --------------------------------------------------------

    await addColumn('users', 'full_name', 'VARCHAR(100) NULL');

    await addColumn('users', 'bio', 'VARCHAR(180) NULL');

    await addColumn(
        'users',
        'avatar_color',
        "VARCHAR(20) NOT NULL DEFAULT '#008069'"
    );

    await addColumn('users', 'last_seen', 'DATETIME NULL');

    await addColumn(
        'conversations',
        'description',
        'VARCHAR(255) NULL'
    );

    await addColumn(
        'conversations',
        'created_by',
        'INT NULL'
    );

    await addColumn(
        'conversation_members',
        'role',
        "VARCHAR(10) NOT NULL DEFAULT 'member'"
    );

    const newDelivered = await addColumn(
        'conversation_members',
        'last_delivered_id',
        'INT NOT NULL DEFAULT 0'
    );

    const newRead = await addColumn(
        'conversation_members',
        'last_read_id',
        'INT NOT NULL DEFAULT 0'
    );

    await addColumn('messages', 'file_name', 'VARCHAR(255) NULL');

    await addColumn('messages', 'file_mime', 'VARCHAR(100) NULL');

    await addColumn('messages', 'file_data', 'LONGTEXT NULL');

    // --------------------------------------------------------
    // 7. INITIALISATION DES INDICATEURS DE LECTURE
    // --------------------------------------------------------

    if (newDelivered || newRead) {

        await pool.query(`
            UPDATE conversation_members cm
            SET
                last_delivered_id = (
                    SELECT COALESCE(MAX(m.id), 0)
                    FROM messages m
                    WHERE m.conversation_id = cm.conversation_id
                ),
                last_read_id = (
                    SELECT COALESCE(MAX(m.id), 0)
                    FROM messages m
                    WHERE m.conversation_id = cm.conversation_id
                )
        `);

        console.log('Indicateurs de lecture initialisés.');
    }

    // --------------------------------------------------------
    // 8. VÉRIFICATION DU TYPE DES MESSAGES
    // --------------------------------------------------------

    const msgType = await column('messages', 'msg_type');

    if (msgType && msgType.type.toLowerCase() !== 'varchar') {

        await pool.query(`
            ALTER TABLE messages
            MODIFY COLUMN msg_type
            VARCHAR(10) NOT NULL DEFAULT 'text'
        `);

        console.log('Type de message mis à jour.');
    }

    const fileData = await column('messages', 'file_data');

    if (fileData && fileData.type.toLowerCase() !== 'longtext') {

        await pool.query(`
            ALTER TABLE messages
            MODIFY COLUMN file_data LONGTEXT NULL
        `);

        console.log('Stockage des fichiers mis à jour.');
    }

    // --------------------------------------------------------
    // 9. CRÉATION DU GROUPE GÉNÉRAL
    // --------------------------------------------------------

    const [groups] = await pool.query(`
        SELECT id
        FROM conversations
        WHERE type = 'group'
        AND title = 'Groupe Général'
        ORDER BY id ASC
        LIMIT 1
    `);

    let groupId;

    if (groups.length > 0) {

        groupId = groups[0].id;

    } else {

        const [result] = await pool.query(`
            INSERT INTO conversations (type, title)
            VALUES ('group', 'Groupe Général')
        `);

        groupId = result.insertId;

        console.log('Groupe Général créé.');
    }

    // Ajouter les utilisateurs existants au groupe général
    await pool.query(`
        INSERT IGNORE INTO conversation_members
            (conversation_id, user_id)
        SELECT ?, id
        FROM users
    `, [groupId]);

    console.log('Membres du Groupe Général vérifiés.');

    console.log('Base BroadCastGroup initialisée avec succès.');

    return true;
}

// ------------------------------------------------------------
// 10. EXPORTATION
// ------------------------------------------------------------

module.exports = {
    pool,
    initDatabase
};
