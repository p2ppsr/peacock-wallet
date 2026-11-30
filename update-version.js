import fs from 'fs';
import path from 'path';

// Get the version from command line arguments
const newVersion = process.argv[2];

if (!newVersion) {
  console.error('Please provide a version number as an argument');
  console.error('Example: node update-version.js 0.2.4');
  process.exit(1);
}

// Validate version format
if (!/^\d+\.\d+\.\d+$/.test(newVersion)) {
  console.error('Version should be in format x.y.z');
  process.exit(1);
}

// Files to update
const filesToUpdate = [
  {
    path: 'package.json',
    update: (content) => {
      const json = JSON.parse(content);
      json.version = newVersion;
      return JSON.stringify(json, null, 2) + '\n';
    }
  },
  {
    path: 'package-lock.json',
    update: (content) => {
      const lock = JSON.parse(content);
      lock.version = newVersion;
      lock.packages[''].version = newVersion;
      return JSON.stringify(lock, null, 2) + '\n';
    }
  },
  {
    path: 'src-tauri/tauri.conf.json',
    update: (content) => {
      const json = JSON.parse(content);
      json.version = newVersion;
      return JSON.stringify(json, null, 2) + '\n';
    }
  },
  {
    path: 'src-tauri/Cargo.toml',
    update: (content) => {
      return content.replace(/^version = ".*?"/m, `version = "${newVersion}"`);
    }
  },
  {
    path: 'src-tauri/Cargo.lock',
    update: (content) => {
      // Update the version in Cargo.lock for the user-wallet package
      return content.replace(
        /(\[\[package\]\]\s+name = "user-wallet"\s+version = ").*?(")/, 
        `$1${newVersion}$2`
      );
    }
  },
  {
    path: 'src-tauri/app.user.wallet.metainfo.xml',
    update: (content) => {
      // Update both version and release date
      const today = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
      return content
        .replace(/<release version=".*?"/, `<release version="${newVersion}"`)
        .replace(/date=".*?"/, `date="${today}"`);
    }
  }
];

// Update each file
filesToUpdate.forEach(file => {
  const filePath = path.resolve(file.path);

  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      const updatedContent = file.update(content);
      fs.writeFileSync(filePath, updatedContent);
      console.log(`Updated ${file.path} to version ${newVersion}`);
    } else {
      throw new Error(`Required version file is missing: ${file.path}`);
    }
  } catch (error) {
    throw new Error(`Failed to update ${file.path}`, { cause: error });
  }
});

console.log(`Version ${newVersion} is prepared for source review. The promotion workflow creates the release tag.`);
