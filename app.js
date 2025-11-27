const express = require('express');
const bcrypt = require('bcrypt');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bodyParser = require('body-parser');
const { Pool } = require('pg');
const multer = require('multer');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs/promises');
const dotenv = require('dotenv').config();

const app = express();
const PORT = process.env.APP_PORT;

// PostgreSQL pool setup
const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_DATABASE,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
});

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname, 'images')));
app.use(express.static(path.join(__dirname, 'views')));
app.use(express.static(path.join(__dirname, 'js')));
app.use(express.static(path.join(__dirname, 'css')));
app.use('/temp', express.static(path.join(__dirname, 'temp')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.use(session({
    store: new pgSession({
        pool: pool, 
    }),
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        maxAge: 1000 * 60 * 60 * 12, // 12 hrs
    },
}));

// Middleware to protect routes
function isAuthenticated(req, res, next) {
    if (req.session && req.session.userId) {
        return next();
    }
    res.redirect('/login');
}

// Multer Configuration
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'temp/');
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + path.extname(file.originalname));
    },
});
const upload = multer({ storage });

// Rate limiter for login attempts
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10, // Limit each IP to 10 login attempts per windowMs
    message: JSON.stringify({ error: 'Too many login attempts from this IP, please try again later.' }),
});

app.use('/login', loginLimiter);

// Nodemailer transporter
const transporter = nodemailer.createTransport({
    service: 'Gmail',
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASSWORD,
    },
});

app.get('/', (req, res) => {
    res.sendFile(__dirname + '/views/landing.html');
});

// Login Route
app.get('/login', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'views', 'login.html'));
});

app.post('/login', loginLimiter, async (req, res) => {
    const { username, password, role } = req.body;

    try {
        const query = `
            SELECT * FROM users
            WHERE username = $1 AND role = $2;
        `;
        const result = await pool.query(query, [username, role]);

        if (result.rows.length === 0) {
            return res.status(400).json({ error: 'Invalid username or role.' });
        }

        const user = result.rows[0];
        const passwordMatch = await bcrypt.compare(password, user.password);

        if (!passwordMatch) {
            return res.status(400).json({ error: 'Incorrect password.' });
        }

        req.session.userId = user.id;
        req.session.role = user.role;

        //return res.redirect('/home');
        return res.status(200).json({ message: 'Login successful! Redirecting...' });
    } catch (error) {
        console.error('Error logging in:', error);
        return res.status(400).json({ error: 'Server error.' });
    }
});

// Serve home.html after successful login
app.get('/home', isAuthenticated, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.session || !req.session.userId) {
        return res.redirect('/login');
    }
    res.sendFile(path.join(__dirname, 'views', 'home.html'));

    const filePath = path.join(__dirname, 'views', 'home.html');
    const roleScript = `<script>const userRole = "${req.session.role}";</script>`;

    // Injecting the role script into the HTML file
    fs.readFile(filePath, 'utf8', (err, data) => {
        if (err) {
            console.error('Error reading file:', err);
            return res.status(500).send('Server error.');
        }

        const modifiedHtml = data.replace(
            '</head>',
            `${roleScript}\n</head>`
        );

        res.send(modifiedHtml);
    });
});

// Search endpoint
app.get('/search-files', async (req, res) => {
    const { subname, category } = req.query;

    try {
        const query = `
            SELECT subject_name, subject_code, category,academic_year,filename
            FROM uploads
            WHERE 
                ($1::text IS NULL OR LOWER(subject_name) = LOWER($1) OR LOWER(subject_code) = LOWER($1))
                AND ($2::text IS NULL OR LOWER(category) = LOWER($2) OR $2::text = '' )
                AND status = 'approved'
        `;
        const values = [
            subname || null,
            category || ""
        ];

        const result = await pool.query(query, values);
        res.json(result.rows);
    } catch (error) {
        console.error('Error executing search query:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

app.get('/api/get-subjects', async (req, res) => {
    const query = req.query.query || '';
    const category = req.query.category;

    try {
        const queryText = `
            SELECT DISTINCT subject_name, subject_code
            FROM uploads
            WHERE 
                (LOWER(subject_name) LIKE LOWER($1) OR LOWER(subject_code) LIKE LOWER($1))
                AND ($2::text IS NULL OR LOWER(category) = LOWER($2))
                AND status = 'approved'
                `;

        const values = [`%${query}%`, category || null];

        const { rows } = await pool.query(queryText, values);

        // Send the response back with the matched subjects
        res.json(rows);
    } catch (err) {
        console.error('Error executing query', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});


// Serve search results page
app.get('/search-results', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.session || !req.session.userId) {
        return res.redirect('/login');
    }
    res.sendFile(path.join(__dirname, 'views', 'searchResult.html'));
});

// Logout route
app.get('/logout', (req, res) => {
    req.session.destroy((err) => {
        if (err) {
            console.error('Error destroying session:', err);
            return res.status(500).send('Failed to log out.');
        }
        res.clearCookie('connect.sid');
        res.redirect('/login');
    });
});

// Middleware to set cache control headers
app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    next();
});


//dashboard route
app.get('/dashboard', isAuthenticated, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.session || !req.session.userId) {
        return res.redirect('/login');
    }
    if (req.session.role !== 'admin') {
        return res.redirect('/access-denied');
    }
    res.sendFile(path.join(__dirname, 'views', 'dashboard.html'));
});

app.get('/access-denied', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Access Denied</title>
            <script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>
        </head>
        <body>
            <script>
                Swal.fire({
                    icon: 'error',
                    title: 'Access Denied',
                    text: 'You are not authorized to access this page.'
                }).then(() => {
                    window.location.href = '/home';
                });
            </script>
        </body>
        </html>
    `);
});

app.get('/upload', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.session || !req.session.userId) {
        return res.redirect('/login');
    }
    res.sendFile(path.join(__dirname, 'views', 'upload.html'));
});

// File Upload Route
app.post('/upload', upload.single('file'), async (req, res) => {
    const {
        subject_name,
        subject_code,
        academic_year,
        category,
        uploaded_by,
        description,
    } = req.body;

    const file = req.file;

    if (!file) {
        return res.status(400).json({ error: 'No file uploaded.' });
    }

    try {
        const query = `
    INSERT INTO uploads 
        (filename, filetype, filesize, uploaded_by, uploaded_at, description, subject_name, subject_code, academic_year, category, status) 
    VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5, $6, $7, $8, $9, 'pending')
`;
        const values = [
            file.filename,     // Corresponds to 'filename'
            file.mimetype,     // Corresponds to 'filetype'
            file.size,         // Corresponds to 'filesize'
            uploaded_by,       // Corresponds to 'uploaded_by'
            description,       // Corresponds to 'description'
            subject_name,      // Corresponds to 'subject_name'
            subject_code,      // Corresponds to 'subject_code'
            academic_year,     // Corresponds to 'academic_year'
            category           // Corresponds to 'category'
        ];

        await pool.query(query, values);
        return res.status(200).json({ message: 'File uploaded successfully. Awaiting admin approval.' });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'An error occurred while saving the data.' });
    }
});

// Admin Approve File Route
app.post('/approve/:id', async (req, res) => {
    const fileId = req.params.id;

    try {
        const fileQuery = `SELECT * FROM uploads WHERE id = $1 AND status = 'pending'`;
        const fileResult = await pool.query(fileQuery, [fileId]);

        if (fileResult.rowCount === 0) {
            return res.status(404).send('File not found or already processed.');
        }

        const file = fileResult.rows[0];
        const tempPath = `./temp/${file.filename}`;
        const permPath = `./uploads/${file.filename}`;

        // Move the file to permanent storage
        await fs.rename(tempPath, permPath);

        // Update the status in the database
        const updateQuery = `UPDATE uploads SET status = 'approved' WHERE id = $1`;
        await pool.query(updateQuery, [fileId]);

        res.send('File approved successfully.');
    } catch (err) {
        console.error(err);
        res.status(500).send('An error occurred while approving the file.');
    }
});

// Admin Reject File Route
app.post('/reject/:id', async (req, res) => {
    const fileId = req.params.id;

    try {
        const fileQuery = `SELECT * FROM uploads WHERE id = $1 AND status = 'pending'`;
        const fileResult = await pool.query(fileQuery, [fileId]);

        if (fileResult.rowCount === 0) {
            return res.status(404).send('File not found or already processed.');
        }

        const file = fileResult.rows[0];
        const tempPath = `./temp/${file.filename}`;

        // Delete the file from temporary storage
        await fs.unlink(tempPath);

        // Remove metadata from the database
        const deleteQuery = `DELETE FROM uploads WHERE id = $1`;
        await pool.query(deleteQuery, [fileId]);

        res.send('File rejected successfully.');
    } catch (err) {
        console.error(err);
        res.status(500).send('An error occurred while rejecting the file.');
    }
});

// View All Pending Files (Admin Dashboard)
app.get('/pending', async (req, res) => {
    try {
        const result = await pool.query(`SELECT * FROM uploads WHERE status = 'pending'`);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).send('An error occurred while retrieving pending files.');
    }
});

// Serve Uploaded Files for Display
app.get('/uploads', (req, res) => {
    fs.readdir(path.join(__dirname, 'uploads'), (err, files) => {
        if (err) {
            return res.status(500).send('Unable to scan files.');
        }
        const fileList = files.map(file => ({
            name: file,
            url: `/uploads/${file}`
        }));
        res.json(fileList);
    });
});


// Serve the signup page
app.get('/signup', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'signup.html'));
});

// Signup Route
app.post('/signup', async (req, res) => {
    const { username, password, 'confirm-password': confirmPassword, email } = req.body;

    // Basic Validation
    if (password !== confirmPassword) {
        return res.status(400).json({ error: 'Passwords do not match.' });
    }

    if (password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    if (!/[A-Z]/.test(password)) {
        return res.status(400).json({ error: 'Password must contain atleast an uppercase letter.' });
    }
    if (!/[a-z]/.test(password)) {
        return res.status(400).json({ error: 'Password must contain atleast a lowercase letter.' });
    }
    if (!/[0-9]/.test(password)) {
        return res.status(400).json({ error: 'Password must contain atleast a number.' });
    }

    // Simple email format check
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        return res.status(400).json({ error: 'Invalid email format.' });
    }

    try {
        // Hashing the password
        const hashedPassword = await bcrypt.hash(password, 10);

        // Insert into the database
        const query = `
            INSERT INTO users (username, email, password, role)
            VALUES ($1, $2, $3, 'user')
            RETURNING id;
        `;
        const result = await pool.query(query, [username, email, hashedPassword]);

        // Return a success message as JSON
        return res.status(200).json({ message: 'Sign Up Successful! Redirecting to login page...' });
    } catch (error) {
        if (error.code === '23505' && error.constraint === 'users_username_key') {
            return res.status(400).json({ error: 'Username already taken' });
        }
        console.error('Error signing up:', error);
        return res.status(500).json({ error: 'Server error. Please try again later.' });
    }
});


// Serve the forgot-password page
app.get('/forgot-password', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'forgot-password.html'));
});

// Forgot Password Route
app.post('/forgot-password', async (req, res) => {
    const { username } = req.body;

    if (!username) {
        return res.status(400).json({ error: 'Username is required.' });
    }

    try {
        const query = 'SELECT email FROM users WHERE username = $1;';
        const { rows } = await pool.query(query, [username]);

        if (rows.length === 0) {
            return res.status(400).json({ error: 'User not found.' });
        }

        const email = rows[0].email;
        const resetToken = Math.random().toString(36).substr(2, 8);

        // Save the token in the database with an expiry time
        await pool.query(`
            UPDATE users
            SET reset_token = $1, reset_token_expires = NOW() + INTERVAL '1 hour'
            WHERE username = $2;
        `, [resetToken, username]);

        // Generate a reset link
        const resetLink = `http://localhost:3002/reset-password?token=${resetToken}`;

        // Sending an email with the reset link
        await transporter.sendMail({
            from: 'team.pyqhub@gmail.com',
            to: email,
            subject: 'Password Reset Request',
            text: `You requested to reset your password. Click the link below or copy and paste it into your browser:\n\n${resetLink}\n\nIf you did not request this, please ignore this email.`,
        });

        return res.status(200).json({ message: 'An email with password reset instructions has been sent.' });
    } catch (error) {
        console.error('Error in forgot-password:', error);
        return res.status(400).json({ error: 'Server error.' });

    }
});

// Serve the forgot-password page
app.get('/reset-password', (req, res) => {
    const { token } = req.query;

    if (!token) {
        return res.status(400).json({ error: 'Invalid or missing reset token.' });
    }

    res.sendFile(path.join(__dirname, 'views', 'reset-password.html'));
});

// Reset Password Route
app.post('/reset-password', async (req, res) => {
    const { resetToken, newPassword, confirmPassword } = req.body;

    if (!resetToken || !newPassword) {
        return res.status(400).json({ error: 'Invalid request data.' });
    }

    try {
        const query = `
        SELECT username 
            FROM users 
            WHERE reset_token = $1 
            AND reset_token_expires > CURRENT_TIMESTAMP AT TIME ZONE 'UTC';
            `;
        const result = await pool.query(query, [resetToken]);

        if (result.rows.length === 0) {
            return res.status(400).json({ error: 'Reset token is invalid or expired.' });
        }

        const { username } = result.rows[0];

        // Password strength validation
        if (newPassword.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
        }
        if (!/[A-Z]/.test(newPassword)) {
            return res.status(400).json({ error: 'Password must contain atleast an uppercase letter.' });
        }
        if (!/[a-z]/.test(newPassword)) {
            return res.status(400).json({ error: 'Password must contain atleast a lowercase letter.' });
        }
        if (!/[0-9]/.test(newPassword)) {
            return res.status(400).json({ error: 'Password must contain atleast a number.' });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).json({ error: 'Passwords do not match.' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);

        await pool.query(
            `UPDATE users 
            SET password = $1, reset_token = NULL, reset_token_expires = NULL 
            WHERE username = $2;`,
            [hashedPassword, username]
        );

        return res.status(200).json({ message: 'Password reset successfully.' });
    } catch (error) {
        console.error('Error resetting password:', error);
        return res.status(500).json({ error: 'Server error. Please try again later.' });
    }
});


// Catch-all route for undefined paths (404)
app.use((req, res) => {
    res.status(404).send('Page not found');
});

// Start the server
app.listen(PORT, () => {
    console.log(`Server running on ${process.env.APP_URL}`);
});
