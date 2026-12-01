/**
 * CSV Anonymizer - Enhanced Version
 * Secure client-side CSV anonymization with improved parsing and error handling
 * @author Fabrizio Salmi
 * @version 1.2.0
 */

// Constants
const CONFIG = {
    MAX_FILE_SIZE: 50 * 1024 * 1024, // 50MB
    PREVIEW_ROWS: 5,
    SUPPORTED_MIME_TYPES: ['text/csv', 'application/csv', 'text/plain'],
    CHUNK_SIZE: 1000, // Process in chunks for large files
};

// --- Header-based data type detection ---
//
// Lives outside the DOMContentLoaded closure so it can be unit tested without a
// DOM: see test/detect-data-type.test.js.
//
// Headers are split into tokens and matched on whole tokens rather than on raw
// substrings. Substring matching was wrong in ways that were both silent and
// systematic: "provider", "video_title", "width" and "residence" all contain
// "id" and were typed as identifiers, "candidate" contains "date", and
// "plate_number" contains "lat" and was typed as a latitude.

const HEADER_SEPARATORS = /[^a-z0-9]+/;

/**
 * Splits a header into lowercase tokens, breaking on separators and on
 * camelCase boundaries. "userId" and "user_id" both yield ["user", "id"].
 * Accented characters are folded so "città" matches "citta".
 * @param {string} header
 * @returns {string[]}
 */
function tokenizeHeader(header) {
    if (!header) return [];
    return String(header)
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(HEADER_SEPARATORS)
        .filter(Boolean);
}

// Multi-token phrases are matched as a contiguous run of tokens, so
// ["credit", "card"] matches "credit_card_number" but not "card_credit".
const HEADER_TYPE_RULES = [
    {
        // Always redacted, whatever the preset says. These identify a specific
        // person or account, and a perturbed version of one is still a
        // recognisable variant of the original.
        type: 'sensitive_id',
        tokens: [
            'ssn', 'sin', 'nino', 'nin', 'itin', 'tin',
            'iban', 'bic', 'swift', 'sepa',
            'vat', 'piva', 'cf', 'nif', 'nie', 'cif', 'dni', 'cpf', 'cnpj',
            'rfc', 'curp', 'pesel', 'bsn', 'aadhaar',
            'passport', 'passaporto', 'pasaporte', 'reisepass',
            'cvv', 'cvc', 'iccid', 'imei',
        ],
        phrases: [
            ['codice', 'fiscale'], ['partita', 'iva'],
            ['tax', 'id'], ['tax', 'code'], ['tax', 'number'],
            ['national', 'id'], ['national', 'insurance'],
            ['social', 'security'], ['social', 'insurance'],
            ['credit', 'card'], ['debit', 'card'], ['card', 'number'],
            ['carta', 'credito'], ['numero', 'carta'],
            ['account', 'number'], ['numero', 'conto'],
            ['bank', 'account'], ['conto', 'corrente'],
            ['driver', 'license'], ['driver', 'licence'],
            ['driving', 'license'], ['driving', 'licence'],
            ['id', 'card'], ['carta', 'identita'], ['documento', 'identita'],
            ['health', 'card'], ['insurance', 'number'], ['policy', 'number'],
        ],
    },
    {
        type: 'email',
        tokens: ['email', 'emails', 'mail', 'mails', 'pec', 'correo'],
        phrases: [['e', 'mail'], ['posta', 'elettronica']],
    },
    {
        type: 'youtube_url',
        tokens: [],
        phrases: [['youtube', 'url'], ['youtube', 'link'], ['yt', 'url']],
        requireAll: ['youtube', 'url'],
    },
    {
        type: 'url',
        tokens: ['url', 'urls', 'uri', 'link', 'links', 'website', 'web',
                 'homepage', 'permalink', 'sito', 'href'],
        phrases: [['web', 'site'], ['site', 'url']],
    },
    {
        type: 'phone',
        tokens: ['phone', 'telephone', 'tel', 'mobile', 'cell', 'cellphone',
                 'fax', 'msisdn', 'telefono', 'cellulare', 'movil', 'handy'],
        phrases: [['phone', 'number'], ['numero', 'telefono']],
    },
    {
        type: 'date',
        tokens: ['date', 'dates', 'datetime', 'timestamp', 'time', 'year',
                 'month', 'day', 'dob', 'birthdate', 'birthday', 'data',
                 'ora', 'anno', 'mese', 'giorno', 'nascita', 'fecha', 'datum'],
        phrases: [['date', 'of', 'birth'], ['data', 'nascita']],
    },
    {
        type: 'latitude',
        tokens: ['latitude', 'lat', 'latitudine', 'latitud'],
        phrases: [],
    },
    {
        type: 'longitude',
        tokens: ['longitude', 'long', 'lng', 'lon', 'longitudine', 'longitud'],
        phrases: [],
    },
    {
        type: 'address',
        tokens: ['address', 'addr', 'street', 'indirizzo', 'via', 'residence',
                 'residenza', 'direccion', 'adresse', 'strasse'],
        phrases: [['street', 'address'], ['home', 'address']],
    },
    {
        type: 'id',
        tokens: ['id', 'ids', 'identifier', 'uuid', 'guid', 'code', 'codice',
                 'number', 'num', 'serial', 'sku', 'ref', 'reference', 'key'],
        phrases: [],
    },
    {
        type: 'currency',
        tokens: ['price', 'cost', 'amount', 'currency', 'value', 'salary',
                 'total', 'balance', 'prezzo', 'costo', 'importo', 'valore',
                 'stipendio', 'saldo'],
        phrases: [],
    },
];

function tokensContainPhrase(tokens, phrase) {
    for (let i = 0; i + phrase.length <= tokens.length; i++) {
        let match = true;
        for (let j = 0; j < phrase.length; j++) {
            if (tokens[i + j] !== phrase[j]) { match = false; break; }
        }
        if (match) return true;
    }
    return false;
}

function matchHeaderRule(tokens, rule) {
    if (rule.requireAll && rule.requireAll.every(t => tokens.includes(t))) return true;
    if (rule.tokens.some(t => tokens.includes(t))) return true;
    return rule.phrases.some(phrase => tokensContainPhrase(tokens, phrase));
}

/**
 * Detects a data type from the column header. Returns null when no rule
 * matches, so the caller can fall back to inspecting the value.
 * @param {string} header
 * @returns {string|null}
 */
function detectTypeFromHeader(header) {
    const tokens = tokenizeHeader(header);
    if (tokens.length === 0) return null;
    for (const rule of HEADER_TYPE_RULES) {
        if (matchHeaderRule(tokens, rule)) return rule.type;
    }
    return null;
}

/**
 * Validates an IBAN with the ISO 13616 mod-97 check. Used to catch account
 * numbers whatever the header of their column says. Only a string with the
 * shape of an IBAN can pass, and about one in a hundred of those does by chance,
 * which is why this is the only value-based sensitive detection here: a Luhn
 * check on a bare number would redact one numeric order id in ten.
 * @param {string} value
 * @returns {boolean}
 */
function isIBAN(value) {
    if (!value) return false;
    const compact = String(value).replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(compact)) return false;

    const rearranged = compact.slice(4) + compact.slice(0, 4);
    let remainder = 0;
    for (const char of rearranged) {
        const digits = char >= 'A' && char <= 'Z'
            ? (char.charCodeAt(0) - 55).toString()
            : char;
        for (const digit of digits) {
            remainder = (remainder * 10 + Number(digit)) % 97;
        }
    }
    return remainder === 1;
}

// The UI is only wired up in a browser. Guarding this lets the detection
// functions above be required from Node by the unit tests.
if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
    // DOM Elements
    const csvFile = document.getElementById('csvFile');
    const fuzzButton = document.getElementById('fuzzButton');
    const previewButton = document.getElementById('previewButton');
    const resetButton = document.getElementById('resetButton');
    const downloadLinkContainer = document.getElementById('downloadLinkContainer');
    const downloadLink = document.getElementById('downloadLink');
    const processingMessage = document.getElementById('processingMessage');
    const progressContainer = document.getElementById('progressContainer');
    const progressBar = document.getElementById('progressBar');
    const errorMessage = document.getElementById('errorMessage');
    const errorText = document.getElementById('errorText');
    const previewContainer = document.getElementById('previewContainer');
    const fileSizeInfo = document.getElementById('fileSizeInfo');
    const fileSize = document.getElementById('fileSize');
    const csvDelimiterSelect = document.getElementById('csvDelimiter');
    const customDelimiterInput = document.getElementById('customDelimiterInput');

    // Configuration UI Elements
    const fuzzPresetInput = document.getElementById('fuzzPreset');
    const redactNumbersCheckbox = document.getElementById('redactNumbers');
    const numberFuzzFactorInput = document.getElementById('numberFuzzFactor');
    const redactDatesCheckbox = document.getElementById('redactDates');
    const dateVariationDaysInput = document.getElementById('dateVariationDays');
    const redactStringsCheckbox = document.getElementById('redactStrings');
    const stringFuzzProbabilityInput = document.getElementById('stringFuzzProbability');
    const redactStringsLightCheckbox = document.getElementById('redactStringsLight');
    const stringLightFuzzProbabilityInput = document.getElementById('stringLightFuzzProbability');  

    const numberFuzzFactorOutput = document.getElementById('numberFuzzFactorOutput');
    const stringFuzzProbabilityOutput = document.getElementById('stringFuzzProbabilityOutput');
    const stringLightFuzzProbabilityOutput = document.getElementById('stringLightFuzzProbabilityOutput');

    // Global state
    let csvData = null;
    let processedData = null;
    let rawCsvText = null;

    /**
     * Resolve the currently selected delimiter character
     */
    function getSelectedDelimiter() {
        const selected = csvDelimiterSelect.value;
        if (selected === 'tab') return '\t';
        if (selected === 'custom') return customDelimiterInput.value.charAt(0) || ',';
        return selected;
    }

    /**
     * Re-parse the currently loaded file if the delimiter changes
     */
    function reparseWithCurrentDelimiter() {
        if (!rawCsvText) return;

        try {
            csvData = parseCSVEnhanced(rawCsvText, getSelectedDelimiter());
            processedData = null;
            downloadLinkContainer.style.display = 'none';
            previewContainer.style.display = 'none';
            fuzzButton.disabled = false;
            showSuccess(`File re-parsed with new delimiter. Found ${csvData.data.length} rows with ${csvData.headers.length} columns.`);
        } catch (error) {
            console.error('Re-parsing error:', error);
            showError(`Error parsing file with selected delimiter: ${error.message}`);
            fuzzButton.disabled = true;
        }
    }

    csvDelimiterSelect.addEventListener('change', () => {
        customDelimiterInput.style.display = csvDelimiterSelect.value === 'custom' ? 'block' : 'none';
        reparseWithCurrentDelimiter();
    });

    customDelimiterInput.addEventListener('input', reparseWithCurrentDelimiter);

    /**
     * File input change handler with enhanced validation
     */
    csvFile.addEventListener('change', async (event) => {
        resetUI();
        const file = event.target.files[0];
        
        if (!file) {
            fuzzButton.disabled = true;
            return;
        }
        
        // Enhanced file validation
        const validationResult = validateFile(file);
        if (!validationResult.valid) {
            showError(validationResult.error);
            fuzzButton.disabled = true;
            return;
        }
        
        // Show file size info
        fileSize.textContent = formatFileSize(file.size);
        fileSizeInfo.style.display = 'block';
        
        try {
            showProcessing('Reading file...');
            const csvText = await readFileAsync(file);
            rawCsvText = csvText;
            csvData = parseCSVEnhanced(csvText, getSelectedDelimiter());
            
            hideProcessing();
            fuzzButton.disabled = false;
            
            // Show success message
            showSuccess(`File loaded successfully! Found ${csvData.data.length} rows with ${csvData.headers.length} columns.`);
            
        } catch (error) {
            console.error('File processing error:', error);
            showError(`Error processing file: ${error.message}`);
            fuzzButton.disabled = true;
        }
    });

    /**
     * Main fuzz button click handler with progress tracking
     */
    fuzzButton.addEventListener('click', async () => {
        if (!csvData) {
            showError("No CSV data to process. Please upload a CSV file.");
            return;
        }
        
        try {
            showProcessing('Anonymizing your data...');
            progressContainer.style.display = 'block';
            
            // Process data with progress updates
            processedData = await processCSVDataAsync(csvData);
            
            hideProcessing();
            
            // Show preview and download options
            showPreview(processedData);
            prepareDownload(processedData);
            
            // Show success message
            showSuccess(`Successfully anonymized ${processedData.data.length} rows of data!`);
            
        } catch (error) {
            console.error('Processing error:', error);
            hideProcessing();
            showError(`Error during anonymization: ${error.message}`);
        }
    });
    
    /**
     * Reset button handler
     */
    resetButton.addEventListener('click', () => {
        csvFile.value = '';
        resetUI();
        csvData = null;
        processedData = null;
        rawCsvText = null;
        fuzzButton.disabled = true;
    });

    /**
     * UI Management Functions
     */
    function resetUI() {
        downloadLinkContainer.style.display = 'none';
        previewContainer.style.display = 'none';
        errorMessage.style.display = 'none';
        processingMessage.style.display = 'none';
        progressContainer.style.display = 'none';
        fileSizeInfo.style.display = 'none';
        progressBar.style.width = '0%';
    }
    
    function showError(message) {
        errorText.textContent = message;
        errorMessage.style.display = 'block';
        hideProcessing();
    }
    
    function showSuccess(message) {
        // Create success alert if it doesn't exist
        let successAlert = document.getElementById('successMessage');
        if (!successAlert) {
            successAlert = document.createElement('div');
            successAlert.id = 'successMessage';
            successAlert.className = 'mt-3 alert alert-success';
            successAlert.setAttribute('role', 'alert');
            successAlert.innerHTML = '<i class="fas fa-check-circle"></i> <span id="successText"></span>';
            errorMessage.parentNode.insertBefore(successAlert, errorMessage);
        }
        document.getElementById('successText').textContent = message;
        successAlert.style.display = 'block';
        errorMessage.style.display = 'none';
        
        // Auto-hide after 5 seconds
        setTimeout(() => {
            successAlert.style.display = 'none';
        }, 5000);
    }
    
    function showProcessing(message = 'Processing...') {
        processingMessage.querySelector('span').textContent = message;
        processingMessage.style.display = 'block';
        errorMessage.style.display = 'none';
    }
    
    function hideProcessing() {
        processingMessage.style.display = 'none';
        progressContainer.style.display = 'none';
    }
    
    function updateProgress(percentage) {
        progressBar.style.width = `${percentage}%`;
        progressBar.setAttribute('aria-valuenow', percentage);
    }
    
    /**
     * Enhanced file validation with security checks
     */
    function validateFile(file) {
        // Check file size
        if (file.size > CONFIG.MAX_FILE_SIZE) {
            return {
                valid: false,
                error: `File size (${formatFileSize(file.size)}) exceeds maximum limit of ${formatFileSize(CONFIG.MAX_FILE_SIZE)}`
            };
        }
        
        // Check file type
        const fileExtension = file.name.split('.').pop().toLowerCase();
        if (fileExtension !== 'csv') {
            return {
                valid: false,
                error: 'Only CSV files are supported. Please select a .csv file.'
            };
        }
        
        // Check MIME type (some browsers might not set it correctly for CSV)
        if (file.type && !CONFIG.SUPPORTED_MIME_TYPES.includes(file.type)) {
            console.warn('Unexpected MIME type:', file.type);
            // Don't fail validation for this, as CSV files often have inconsistent MIME types
        }
        
        return { valid: true };
    }
    
    /**
     * Format file size in human readable format
     */
    function formatFileSize(bytes) {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }
    
    /**
     * Read file asynchronously
     */
    function readFileAsync(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            
            reader.onload = (e) => {
                resolve(e.target.result);
            };
            
            reader.onerror = () => {
                reject(new Error('Failed to read the file'));
            };
            
            reader.readAsText(file, 'UTF-8');
        });
    }
    
    /**
     * Enhanced CSV parser that handles quoted fields and edge cases
     */
    function parseCSVEnhanced(csvText, delimiter = ',', quote = '"') {
        if (!csvText || csvText.trim() === '') {
            throw new Error('CSV file is empty or contains no data');
        }
        
        const lines = csvText.trim().split('\n');
        if (lines.length < 2) {
            throw new Error('CSV file must contain at least a header row and one data row');
        }
        
        // Parse header
        const headers = parseCSVLine(lines[0], delimiter, quote);
        if (headers.length === 0) {
            throw new Error('CSV file has no columns in the header row');
        }
        
        // Parse data rows
        const data = [];
        const errors = [];
        
        for (let i = 1; i < lines.length; i++) {
            const lineNumber = i + 1;
            try {
                const values = parseCSVLine(lines[i], delimiter, quote);
                if (values.length === 0 && lines[i].trim() === '') {
                    continue; // Skip empty lines
                }
                
                const row = {};
                for (let j = 0; j < headers.length; j++) {
                    row[headers[j]] = j < values.length ? values[j] : '';
                }
                data.push(row);
                
            } catch (error) {
                errors.push(`Line ${lineNumber}: ${error.message}`);
                if (errors.length > 10) { // Limit error collection
                    errors.push('... (more errors truncated)');
                    break;
                }
            }
        }
        
        if (errors.length > 0) {
            console.warn('CSV parsing warnings:', errors);
        }
        
        if (data.length === 0) {
            throw new Error('No valid data rows found in CSV file');
        }
        
        return { headers, data, warnings: errors };
    }
    
    /**
     * Parse a single CSV line handling quotes and escaping
     */
    function parseCSVLine(line, delimiter = ',', quote = '"') {
        const values = [];
        let current = '';
        let inQuotes = false;
        let i = 0;
        
        while (i < line.length) {
            const char = line[i];
            const nextChar = i < line.length - 1 ? line[i + 1] : null;
            
            if (char === quote) {
                if (inQuotes && nextChar === quote) {
                    // Escaped quote ("" inside quoted field)
                    current += quote;
                    i += 2;
                    continue;
                } else {
                    // Toggle quote state
                    inQuotes = !inQuotes;
                }
            } else if (char === delimiter && !inQuotes) {
                // End of field
                values.push(current.trim());
                current = '';
            } else {
                current += char;
            }
            i++;
        }
        
        // Add the last field
        values.push(current.trim());
        
        return values;
    }
    
    /**
     * Process CSV data asynchronously with progress updates
     */
    async function processCSVDataAsync(csvObject) {
        const totalRows = csvObject.data.length;
        const chunkSize = Math.min(CONFIG.CHUNK_SIZE, Math.ceil(totalRows / 10));
        const fuzzedData = { headers: [...csvObject.headers], data: [] };
        
        for (let i = 0; i < totalRows; i += chunkSize) {
            const chunk = csvObject.data.slice(i, i + chunkSize);
            const processedChunk = await processChunk(chunk, csvObject.headers);
            fuzzedData.data.push(...processedChunk);
            
            // Update progress
            const progress = Math.min(100, Math.round(((i + chunkSize) / totalRows) * 100));
            updateProgress(progress);
            
            // Allow UI to update
            await new Promise(resolve => setTimeout(resolve, 1));
        }
        
        return fuzzedData;
    }
    
    /**
     * Process a chunk of CSV data
     */
    async function processChunk(chunk, headers) {
        const processedChunk = [];
        
        // Get configuration values
        const config = {
            numberFuzzFactor: parseFloat(numberFuzzFactorInput.value),
            dateVariationDays: parseInt(dateVariationDaysInput.value, 10),
            stringFuzzProbability: parseFloat(stringFuzzProbabilityInput.value),
            stringLightFuzzProbability: parseFloat(stringLightFuzzProbabilityInput.value),
            redactNumbers: redactNumbersCheckbox.checked,
            redactDates: redactDatesCheckbox.checked,
            redactStrings: redactStringsCheckbox.checked,
            redactStringsLight: redactStringsLightCheckbox.checked
        };
        
        for (const row of chunk) {
            const fuzzedRow = {};
            for (const header of headers) {
                const originalValue = row[header];
                fuzzedRow[header] = anonymizeValue(originalValue, header, config);
            }
            processedChunk.push(fuzzedRow);
        }
        
        return processedChunk;
    }
    
    /**
     * Anonymize a single value based on its type and configuration
     */
    function anonymizeValue(value, header, config) {
        if (!value) return value;
        
        const dataType = detectDataType(value, header.toLowerCase());
        
        switch (dataType) {
            case 'sensitive_id':
                // National identifiers, bank and card numbers. Always redacted,
                // whatever the preset says: a perturbed tax code or IBAN is
                // still a recognisable variant of the original, so there is no
                // fuzz factor at which returning one would be safe.
                return "REDACTED";
            case 'number':
                return config.redactNumbers ? "REDACTED" : fuzzNumber(value, config.numberFuzzFactor);
            case 'date':
                return config.redactDates ? "REDACTED" : fuzzDate(value, config.dateVariationDays);
            case 'email':
                return fuzzEmail(value);
            case 'phone':
                return "REDACTED"; // Always redact phone numbers for privacy
            case 'youtube_url':
                return fuzzYoutubeURL(value);
            case 'url':
                return fuzzURL(value);
            case 'latitude':
            case 'longitude':
                return config.redactNumbers ? "REDACTED" : fuzzGeoCoordinate(value, config.numberFuzzFactor);
            case 'address':
                return fuzzAddress(value, config.stringLightFuzzProbability);
            case 'id':
            case 'identifier':
                return config.redactStringsLight ? "REDACTED" : 
                       fuzzStringLightLengthPreserving(value, config.stringLightFuzzProbability, 'alphanumeric');
            case 'currency':
                return config.redactNumbers ? "REDACTED" : fuzzNumber(value, config.numberFuzzFactor);
            case 'string':
            default:
                if (dataType === 'string' && config.redactStrings) {
                    return "REDACTED";
                } else if (dataType === 'string') {
                    return fuzzString(value, config.stringFuzzProbability);
                } else {
                    return config.redactStringsLight ? "REDACTED" : 
                           fuzzStringLight(value, config.stringLightFuzzProbability);
                }
        }
    }
    
    /**
     * Show preview of processed data
     */
    function showPreview(processedData) {
        const previewTable = document.getElementById('previewTable');
        const previewRows = Math.min(CONFIG.PREVIEW_ROWS, processedData.data.length);
        
        // Built through the DOM rather than assembled as markup. Every value here
        // was already escaped, so this closes nothing; it removes the requirement
        // to keep escaping it. textContent has no markup to escape, so a header
        // called <script> stays a header called <script> no matter who edits this
        // next.
        previewTable.replaceChildren();
        
        const headRow = previewTable.createTHead().insertRow();
        processedData.headers.forEach(header => {
            const cell = document.createElement('th');
            cell.scope = 'col';
            cell.textContent = header;
            headRow.appendChild(cell);
        });
        
        const body = previewTable.createTBody();
        for (let i = 0; i < previewRows; i++) {
            const row = processedData.data[i];
            const tr = body.insertRow();
            processedData.headers.forEach(header => {
                // ?? rather than ||: a cell holding 0 or false is a value, not a gap.
                tr.insertCell().textContent = String(row[header] ?? '');
            });
        }
        
        previewContainer.style.display = 'block';
    }
    
    /**
     * Prepare download link for processed data
     */
    function prepareDownload(processedData) {
        const csvText = convertToCSV(processedData, getSelectedDelimiter());
        downloadLink.href = createDownloadLink(csvText);
        
        // Set filename with timestamp
        const timestamp = new Date().toISOString().slice(0, 19).replace(/[:\-T]/g, '');
        downloadLink.download = `anonymized_data_${timestamp}.csv`;
        
        downloadLinkContainer.style.display = 'block';
    }
    

    // --- CSV Parsing Function (same as before) ---
    function parseCSV(csvText, delimiter = ',', quote = '"') {
        const lines = csvText.trim().split('\n');
        const headers = lines[0].split(delimiter).map(header => header.trim().replace(/^"+|"+$/g, '')); // Remove quotes from headers
        const data = [];

        for (let i = 1; i < lines.length; i++) {
            const currentLine = lines[i].split(delimiter);
            const row = {};
            for (let j = 0; j < headers.length; j++) {
                let value = currentLine[j] ? currentLine[j].trim().replace(/^"+|"+$/g, '') : ''; // Remove quotes from values and handle missing values
                row[headers[j]] = value;
            }
            data.push(row);
        }
        return { headers: headers, data: data };
    }

    // --- CSV Conversion Function (same as before) ---
    function convertToCSV(csvObject, delimiter = ',', quote = '"') {
        const headerRow = csvObject.headers.map(header => quote + header + quote).join(delimiter) + '\n';
        let dataRows = '';
        for (const row of csvObject.data) {
            const rowValues = csvObject.headers.map(header => quote + (row[header] || '') + quote).join(delimiter); // Handle potentially missing keys
            dataRows += rowValues + '\n';
        }
        return headerRow + dataRows;
    }


    // --- Data Type Detection ---
    // The header rules and the IBAN check live at file scope, above, so they can
    // be unit tested. This wrapper keeps the value-based fallbacks.

    function detectDataType(value, headerLower) {
        if (!value) return 'string'; // Empty values carry nothing to protect

        // Before the header: a column called "value" or "data" is typed as a
        // currency or a date, and the fuzzers for those return what they cannot
        // parse unchanged. An IBAN is sensitive whatever its column is called.
        if (isIBAN(value)) return 'sensitive_id';

        const headerType = detectTypeFromHeader(headerLower);
        if (headerType) return headerType;

        // Pattern-based checks, used when the header says nothing useful.
        if (isEmail(value)) return 'email';
        if (isYoutubeURL(value)) return 'youtube_url';
        if (isURL(value)) return 'url';
        if (isDate(value)) return 'date';
        if (isNumeric(value)) return 'number';

        return 'string'; // Default to string if no other type is detected
    }

    // --- Helper Fuzzing Functions (IMPROVED and added fuzzEmail - Now configurable) ---

    function generateRandomName() {
        const firstNames = ["Alice", "Bob", "Charlie", "David", "Eve", "Frank", "Grace", "Harry", "Ivy", "Jack", "Liam", "Olivia", "Noah", "Emma", "Jackson", "Ava", "Aiden", "Sophia", "Lucas", "Isabella"];
        const lastNames = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez", "Anderson", "Taylor", "Thomas", "Hernandez", "Moore", "Martin", "Jackson", "Thompson", "White", "Lopez"];
        const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
        const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
        return `${firstName} ${lastName}`;
    }

    function generateRandomEmail() {
        const domains = ["example.com", "mail.net", "domain.org", "email.co", "techmail.io", "web.info", "service.biz"];
        const usernames = ["user", "test", "info", "contact", "support", "account", "help", "sales", "marketing", "admin", "service"];
        const usernameVariations = ["", ".", "-", "_", "123"]; // Variations to make usernames a bit more diverse
        const domainExtensions = [".com", ".net", ".org", ".io", ".info", ".biz"]; // More extension variety

        const baseUsername = usernames[Math.floor(Math.random() * usernames.length)];
        const usernameExtension = usernameVariations[Math.floor(Math.random() * usernameVariations.length)];
        const fullUsername = baseUsername + usernameExtension + Math.floor(Math.random() * 1000); // Added number at end

        const domainName = domains[Math.floor(Math.random() * domains.length)];
        const domainExtension = domainExtensions[Math.floor(Math.random() * domainExtensions.length)];
        const fullDomain = domainName + domainExtension;

        return `${fullUsername}@${fullDomain}`;
    }

    function fuzzNumber(numberString, fuzzFactor) {
        const num = parseFloat(numberString);
        if (isNaN(num)) return numberString;

        const variationType = Math.random(); // Introduce different types of variation
        let variation = 0;

        if (variationType < 0.5) { // 50% chance: percentage variation (as before, but slightly enhanced range)
            variation = num * fuzzFactor * (Math.random() * 2 - 1); // Range -fuzzFactor to +fuzzFactor
        } else if (variationType < 0.8) { // 30% chance: fixed amount variation (small amount)
            variation = (Math.random() * 2 - 1) * fuzzFactor * 10; // +/- up to 10 * fuzzFactor
        } else { // 20% chance: replace with near zero or a small integer
            variation = Math.random() < 0.5 ? 0 : Math.floor(Math.random() * 5) * (Math.random() < 0.5 ? 1 : -1); // 0 or small int +/-
        }

        const result = num + variation;

        // Preserve the original numeric format: integers stay integers, and
        // decimals keep their original precision instead of always being forced to 2 places.
        const trimmed = numberString.trim();
        if (/^[+-]?\d+$/.test(trimmed)) {
            return Math.round(result).toString();
        }

        const decimalMatch = trimmed.match(/\.(\d+)$/);
        const decimalPlaces = decimalMatch ? decimalMatch[1].length : 2;
        return result.toFixed(decimalPlaces);
    }

    function fuzzDate(dateString, dayVariationDays) {
        if (!dateString) return "";
        const date = new Date(dateString);
        if (isNaN(date)) return dateString;

        const variationType = Math.random();
        let dateVariation = 0;

        if (variationType < 0.7) { // 70% chance: day variation (as before)
            dateVariation = Math.floor(Math.random() * (dayVariationDays * 2 + 1)) - dayVariationDays;
        } else if (variationType < 0.9) { // 20% chance: month variation (smaller range)
            dateVariation = Math.floor(Math.random() * 3) - 1; // -1, 0, or 1 month variation
            date.setMonth(date.getMonth() + dateVariation);
            dateVariation = 0; // Reset day variation after month change
        } else { // 10% chance: year variation (small range)
            dateVariation = Math.floor(Math.random() * 3) - 1; // -1, 0, or 1 year variation
            date.setFullYear(date.getFullYear() + dateVariation);
            dateVariation = 0; // Reset day variation after year change
        }

        if (variationType < 0.7) { // Apply day variation only for the most common case to avoid compounding changes
            date.setDate(date.getDate() + dateVariation);
        }

        return date.toISOString().slice(0, 10);
    }

    function fuzzURL(url) {
        if (!url) return "";
        try {
            const urlObj = new URL(url);
            const fuzzPart = Math.random();

            if (fuzzPart < 0.3) { // 30% chance: Fuzz path
                const pathSegments = urlObj.pathname.split('/');
                const fuzzedPathSegments = pathSegments.map(segment => fuzzStringLightLengthPreserving(segment, parseFloat(stringLightFuzzProbabilityInput.value))); // Using length preserving version
                urlObj.pathname = fuzzedPathSegments.join('/');
            } else if (fuzzPart < 0.6) { // 30% chance: Fuzz domain (subtle typo)
                let domain = urlObj.hostname;
                if (domain.length > 3) {
                    const indexToFuzz = Math.floor(Math.random() * (domain.length - 1));
                    domain = domain.substring(0, indexToFuzz) + String.fromCharCode(domain.charCodeAt(indexToFuzz) + (Math.random() < 0.5 ? 1 : -1)) + domain.substring(indexToFuzz + 1);
                    urlObj.hostname = domain;
                }
            } else if (fuzzPart < 0.8) { // 20% chance: Add/modify query parameter
                urlObj.searchParams.set('fuzzed', Math.random().toString(36).substring(7) + (urlObj.searchParams.has('fuzzed') ? "_modified" : ""));
            } else { // 20% chance:  Slightly alter protocol (http vs https)
                if (urlObj.protocol === 'http:') {
                    urlObj.protocol = 'https:';
                } else if (urlObj.protocol === 'https:') {
                    urlObj.protocol = 'http:';
                }
            }
            return urlObj.toString();
        } catch (e) {
            return fuzzStringLightLengthPreserving(url, parseFloat(stringLightFuzzProbabilityInput.value)); // Fallback to length preserving string fuzzing
        }
    }

    function fuzzYoutubeURL(url) {
        if (!url) return "";
        try {
            const urlObj = new URL(url);
            const params = new URLSearchParams(urlObj.search);
            const pathnameParts = urlObj.pathname.split('/');

            if (urlObj.hostname === 'www.youtube.com' || urlObj.hostname === 'youtube.com' || urlObj.hostname === 'm.youtube.com' || urlObj.hostname === 'youtu.be') {
                if (urlObj.hostname === 'youtu.be') { // youtu.be format: youtu.be/{video_id}
                    if (pathnameParts.length > 1 && pathnameParts[1]) {
                        const videoId = pathnameParts[1];
                        pathnameParts[1] = fuzzStringLightLengthPreserving(videoId, 0.3, 'alphanumeric'); // Fuzz video ID, keep alphanumeric
                    }
                } else if (pathnameParts[1] === 'watch' && params.has('v')) { // Standard watch format: /watch?v={video_id}
                    const videoId = params.get('v');
                    params.set('v', fuzzStringLightLengthPreserving(videoId, 0.3, 'alphanumeric')); // Fuzz video ID, keep alphanumeric
                } else if (pathnameParts[1] === 'channel' && pathnameParts.length > 2) { // Channel URL: /channel/{channel_id}
                    const channelId = pathnameParts[2];
                    pathnameParts[2] = fuzzStringLightLengthPreserving(channelId, 0.2, 'alphanumeric'); // Fuzz channel ID
                } else if (pathnameParts[1] === 'user' && pathnameParts.length > 2) { // User URL: /user/{username}
                    const username = pathnameParts[2];
                    pathnameParts[2] = fuzzStringLightLengthPreserving(username, 0.2); // Fuzz username
                } else if (pathnameParts[1] === 'c' && pathnameParts.length > 2) { // Custom channel URL: /c/{custom_name}
                    const customName = pathnameParts[2];
                    pathnameParts[2] = fuzzStringLightLengthPreserving(customName, 0.2); // Fuzz custom name
                }
                urlObj.pathname = pathnameParts.join('/');
                urlObj.search = params.toString();
                return urlObj.toString();
            }
            return fuzzURL(url); // Fallback to general URL fuzzing if not recognized as YouTube
        } catch (e) {
            return fuzzStringLightLengthPreserving(url, parseFloat(stringLightFuzzProbabilityInput.value)); // Fallback to string fuzzing
        }
    }

    function fuzzEmail(email) {
        if (!email) return "";
        const parts = email.split('@');
        if (parts.length !== 2) return fuzzStringLightLengthPreserving(email, parseFloat(stringLightFuzzProbabilityInput.value));

        let username = parts[0];
        let domain = parts[1];
        const fuzzPart = Math.random();

        if (fuzzPart < 0.4) { // 40% chance: Fuzz username
            username = fuzzStringLightLengthPreserving(username, parseFloat(stringLightFuzzProbabilityInput.value));
        } else if (fuzzPart < 0.8) { // 40% chance: Fuzz domain part
            const domainParts = domain.split('.');
            const fuzzedDomainParts = domainParts.map(part => fuzzStringLightLengthPreserving(part, parseFloat(stringLightFuzzProbabilityInput.value)));
            domain = fuzzedDomainParts.join('.');
        } else { // 20% chance: Add subdomain or change TLD subtly
            if (Math.random() < 0.5) { // Add subdomain
                const subdomain = fuzzStringLightLengthPreserving("sub", parseFloat(stringLightFuzzProbabilityInput.value));
                domain = `${subdomain}.${domain}`;
            } else { // Slight TLD change (e.g., .com to .co)
                const domainParts = domain.split('.');
                if (domainParts.length > 1) {
                    domainParts[domainParts.length - 1] = fuzzStringLightLengthPreserving(domainParts[domainParts.length - 1], 0.3); // Less aggressive fuzz on TLD
                    domain = domainParts.join('.');
                }
            }
        }

        return `${username}@${domain}`;
    }

    function fuzzString(text, fuzzProbability) {
        if (!text) return "";
        let fuzzed = "";
        const operations = ['insert', 'delete', 'substitute', 'transpose', 'repeat'];
        for (let i = 0; i < text.length; i++) {
            if (Math.random() < fuzzProbability) {
                const operationType = operations[Math.floor(Math.random() * operations.length)]; // Random operation

                switch (operationType) {
                    case 'insert':
                        fuzzed += getRandomChar(); // Insert a random character
                        fuzzed += text[i];
                        break;
                    case 'delete':
                        // Skip current character (delete it)
                        break;
                    case 'substitute':
                        fuzzed += getRandomChar(); // Substitute with a random character
                        break;
                    case 'transpose':
                        if (i < text.length - 1 && Math.random() < 0.5) { // Swap with next character
                            fuzzed += text[i+1];
                            fuzzed += text[i];
                            i++; // Skip next character as it's already processed
                        } else {
                            fuzzed += text[i]; // No swap, just keep current char
                        }
                        break;
                    case 'repeat':
                        fuzzed += text[i];
                        fuzzed += text[i]; // Repeat current character
                        break;
                    default:
                        fuzzed += text[i]; // No fuzzing
                }
            } else {
                fuzzed += text[i];
            }
        }
        return fuzzed;
    }

    function fuzzStringLight(text, fuzzProbability) {
         if (!text) return "";
        if (text.length <= 3) return fuzzString(text, fuzzProbability); // Fallback for short strings

        let fuzzed = "";
        const lightOperations = ['substitute', 'transpose', 'caseFlip']; // Lighter operations
        for (let i = 0; i < text.length; i++) {
            if (Math.random() < fuzzProbability) {
                const operationType = lightOperations[Math.floor(Math.random() * lightOperations.length)];

                switch (operationType) {
                    case 'substitute':
                        fuzzed += getRandomChar();
                        break;
                    case 'transpose':
                        if (i < text.length - 1 && Math.random() < 0.3) { // Less frequent transpose for light fuzz
                            fuzzed += text[i+1];
                            fuzzed += text[i];
                            i++;
                        } else {
                            fuzzed += text[i];
                        }
                        break;
                    case 'caseFlip':
                        const char = text[i];
                        if (char === char.toLowerCase() && char.toUpperCase() !== char) {
                            fuzzed += char.toUpperCase();
                        } else if (char === char.toUpperCase() && char.toLowerCase() !== char) {
                            fuzzed += char.toLowerCase();
                        } else {
                            fuzzed += char; // Keep as is if not a letter or already mixed case
                        }
                        break;
                    default:
                        fuzzed += text[i];
                }
            } else {
                fuzzed += text[i];
            }
        }
        return fuzzed;
    }

    function fuzzStringLightLengthPreserving(text, fuzzProbability, charSetType = 'alphanumeric') {
        if (!text) return "";
        let fuzzed = "";
        const charSet = getCharset(charSetType);

        for (let i = 0; i < text.length; i++) {
            if (Math.random() < fuzzProbability) {
                fuzzed += charSet.charAt(Math.floor(Math.random() * charSet.length)); // Substitute with random char from charset
            } else {
                fuzzed += text[i];
            }
        }
        return fuzzed;
    }

    function getCharset(charSetType) {
        switch (charSetType) {
            case 'alphanumeric':
                return "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
            case 'numeric':
                return "0123456789";
            case 'alphabetic':
                return "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
            case 'hex':
                return "0123456789abcdef";
            default: // default to alphanumeric
                return "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        }
    }

    function getRandomChar() {
        return getCharset('alphanumeric').charAt(Math.floor(Math.random() * getCharset('alphanumeric').length));
    }


    // --- New Fuzzing Functions for extended types ---

    function fuzzGeoCoordinate(coordinateString, fuzzFactor) {
        const coord = parseFloat(coordinateString);
        if (isNaN(coord)) return coordinateString;
        // Simple fuzzing: add a small random variation, keeping it within reasonable bounds might be needed for real-world coordinates
        const variation = fuzzFactor * (Math.random() * 2 - 1); // Variation based on fuzzFactor
        return (coord + variation).toFixed(6); // Keep precision, adjust as needed
    }

    function fuzzAddress(addressString, fuzzProbability) {
        if (!addressString) return "";
        // Very basic address fuzzing -  more sophisticated methods would involve address parsing and rule-based modification
        // For now, just apply light string fuzzing to the address as a whole.
        return fuzzStringLight(addressString, fuzzProbability);
    }


    // --- Type Checking Functions (updated for header-name ignorance, added isEmail) ---
    function isNumeric(value) {
        return !isNaN(value) && !isNaN(parseFloat(value));
    }

    function isDate(value) {
        // Plain numbers (ids, counts, years-as-quantities, etc.) are not dates, even though
        // JS's lenient Date parser happily accepts bare integers like "5" or "1001".
        if (isNumeric(value)) return false;
        const date = new Date(value);
        return !isNaN(date) && date.toString() !== 'Invalid Date';
    }

    function isURL(value) {
        try {
            new URL(value);
            return true;
        } catch {
            return false;
        }
    }

    function isYoutubeURL(value) {
        try {
            const url = new URL(value);
            return url.hostname === 'www.youtube.com' || url.hostname === 'youtube.com' || url.hostname === 'm.youtube.com' || url.hostname === 'youtu.be';
        } catch {
            return false;
        }
    }

    function isEmail(value) {
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    }


    // --- Download Link Creation Function (same as before) ---
    function createDownloadLink(csvText) {
        const blob = new Blob([csvText], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        return url;
    }

    // --- Event Listeners for UI Updates (for output elements) ---
    numberFuzzFactorInput.addEventListener('input', () => {
        numberFuzzFactorOutput.textContent = numberFuzzFactorInput.value;
    });
    stringFuzzProbabilityInput.addEventListener('input', () => {
        stringFuzzProbabilityOutput.textContent = stringFuzzProbabilityInput.value;
    });
    stringLightFuzzProbabilityInput.addEventListener('input', () => {
        stringLightFuzzProbabilityOutput.textContent = stringLightFuzzProbabilityInput.value;
    });

    // --- Preset Handling ---
    fuzzPresetInput.addEventListener('change', () => {
        const selectedPreset = fuzzPresetInput.value;
        applyPresetSettings(selectedPreset);
    });

    // The three presets are a ladder: each redacts everything the one below it
    // redacts, and more. Columns detected as sensitive identifiers are redacted
    // by all of them, including Mild, and cannot be fuzzed instead.
    function applyPresetSettings(presetName) {
        let numberFuzzFactor = 0.3;
        let dateVariationDays = 30;
        let stringFuzzProbability = 0.4;
        let stringLightFuzzProbability = 0.15;
        let redactNumbers = false;
        let redactDates = false;
        let redactStrings = false;
        let redactStringsLight = false;

        switch (presetName) {
            case 'mild':
                // Redacts identifier-like columns, fuzzes everything else
                // lightly so the file stays usable as a fixture.
                numberFuzzFactor = 0.1;
                dateVariationDays = 10;
                stringFuzzProbability = 0.2;
                stringLightFuzzProbability = 0.05;
                redactNumbers = false;
                redactDates = false;
                redactStrings = false;
                redactStringsLight = true; // Mild redact IDs/light strings
                break;
            case 'moderate':
                // Redacts what identifies (free text and identifiers) and fuzzes
                // what is only quantitative, so the shape of the data survives
                // for testing. Previously this preset redacted nothing at all,
                // which made it weaker than Mild despite its name.
                numberFuzzFactor = 0.3;
                dateVariationDays = 30;
                stringFuzzProbability = 0.4;
                stringLightFuzzProbability = 0.15;
                redactNumbers = false;
                redactDates = false;
                redactStrings = true;
                redactStringsLight = true;
                break;
            case 'aggressive':
                numberFuzzFactor = 0.7;
                dateVariationDays = 90;
                stringFuzzProbability = 0.7;
                stringLightFuzzProbability = 0.3;
                redactNumbers = true;
                redactDates = true;
                redactStrings = true;
                redactStringsLight = true;
                break;
            case 'custom':
            default:
                // Custom - use current values in UI, or defaults if not set in UI yet.
                break;
        }

        // Update UI elements with preset values (only if not 'custom')
        if (presetName !== 'custom') {
            numberFuzzFactorInput.value = numberFuzzFactor;
            numberFuzzFactorOutput.textContent = numberFuzzFactor.toFixed(2);
            dateVariationDaysInput.value = dateVariationDays;
            stringFuzzProbabilityInput.value = stringFuzzProbability;
            stringFuzzProbabilityOutput.textContent = stringFuzzProbability.toFixed(2);
            stringLightFuzzProbabilityInput.value = stringLightFuzzProbability;
            stringLightFuzzProbabilityOutput.textContent = stringLightFuzzProbability.toFixed(2);
            redactNumbersCheckbox.checked = redactNumbers;
            redactDatesCheckbox.checked = redactDates;
            redactStringsCheckbox.checked = redactStrings;
            redactStringsLightCheckbox.checked = redactStringsLight;
        }
    }

});

// Exported for the unit tests; ignored by the browser, which has no `module`.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { tokenizeHeader, detectTypeFromHeader, isIBAN, HEADER_TYPE_RULES };
}
